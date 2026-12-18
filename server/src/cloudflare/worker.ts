/**
 * Relais MiSide — version Cloudflare Workers + Durable Objects.
 *
 *  - Un Durable Object « RelayHub » unique (juridiction UE) tient toutes les WebSockets, avec
 *    l'API d'hibernation (on ne paie pas les connexions inactives).
 *  - Un Durable Object « LegalLog » séparé (juridiction UE) : journal légal en ajout seul, 1 an.
 *  - TLS : automatique (workers.dev ou domaine perso). Les requêtes http:// sont refusées.
 *  - Aucun journal Cloudflare activé par le code (observability désactivée dans wrangler.toml).
 */
import { DurableObject } from 'cloudflare:workers';
import { createAdminHandler } from '../core/admin';
import { SqlLegalStore, type LegalEvent, type LegalRow } from '../core/legal';
import { Relay, type Conn, type ConnState } from '../core/relay';
import { SqlRelayStore, type SqlDriver, type SqlValue } from '../core/store';
import { cloudflareTurnProvider, coturnProvider, type TurnProvider } from '../core/turn';

export interface Env {
  HUB: DurableObjectNamespace<RelayHub>;
  LEGAL: DurableObjectNamespace<LegalLog>;
  IP_HASH_SECRET: string;
  ADMIN_TOKEN: string;
  RELAY_HOST?: string;
  ALLOWED_ORIGINS?: string;
  LEGAL_LOG_PUBLIC_KEY?: string;
  /** Cloudflare Realtime TURN (recommandé sur cette option). */
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
  /** Ou un coturn à soi. */
  TURN_SECRET?: string;
  TURN_URLS?: string;
  /** "1" uniquement pour `wrangler dev` en local (http). */
  ALLOW_INSECURE_DEV?: string;
}

function sqlDriver(sql: SqlStorage): SqlDriver {
  return {
    query: <T>(q: string, ...params: SqlValue[]) => sql.exec(q, ...params).toArray() as T[],
    script: (q: string) => void sql.exec(q),
  };
}

function euNamespace<T extends Rpc.DurableObjectBranded | undefined>(ns: DurableObjectNamespace<T>): DurableObjectNamespace<T> {
  try {
    return ns.jurisdiction('eu');
  } catch {
    return ns; // wrangler dev local : pas de juridiction
  }
}

const hubStub = (env: Env) => euNamespace(env.HUB).get(euNamespace(env.HUB).idFromName('global'), { locationHint: 'weur' });
const legalStub = (env: Env) => euNamespace(env.LEGAL).get(euNamespace(env.LEGAL).idFromName('legal'), { locationHint: 'weur' });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.protocol !== 'https:' && env.ALLOW_INSECURE_DEV !== '1') return new Response('HTTPS requis', { status: 403 });
    if (url.pathname === '/health') return new Response('ok');
    if (url.pathname === '/ws') {
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('WebSocket attendue', { status: 426 });
      const allowed = (env.ALLOWED_ORIGINS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (allowed.length && !allowed.includes(req.headers.get('origin') ?? '')) return new Response('Origine refusée', { status: 403 });
      return hubStub(env).fetch(req);
    }
    if (url.pathname.startsWith('/admin/')) return hubStub(env).fetch(req);
    return new Response('MiSide relay', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

export class RelayHub extends DurableObject<Env> {
  private readonly relay: Relay;
  private readonly store: SqlRelayStore;
  private readonly wrappers = new Map<WebSocket, Conn>();
  private readonly admin: (req: Request) => Promise<Response>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new SqlRelayStore(sqlDriver(ctx.storage.sql));
    let turn: TurnProvider | null = null;
    if (env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) turn = cloudflareTurnProvider({ keyId: env.CF_TURN_KEY_ID, apiToken: env.CF_TURN_API_TOKEN });
    else if (env.TURN_SECRET && env.TURN_URLS) turn = coturnProvider({ secret: env.TURN_SECRET, urls: env.TURN_URLS.split(',').map((s) => s.trim()) });
    this.relay = new Relay({
      store: this.store,
      legal: { append: (e: LegalEvent) => legalStub(env).append(e) },
      turn,
      ipHashSecret: env.IP_HASH_SECRET,
      host: env.RELAY_HOST || null,
    });
    this.admin = createAdminHandler({
      token: env.ADMIN_TOKEN,
      store: this.store,
      kick: (id, ip) => this.relay.kick(id, ip),
      liveStats: () => this.relay.stats(),
      legalExport: (from, to) => legalStub(env).exportRows(from, to),
    });
    // Ping applicatif traité sans réveiller l'objet.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    // Réveil après hibernation : on reconstruit l'index des connexions authentifiées.
    for (const ws of ctx.getWebSockets()) {
      const c = this.wrap(ws);
      if (c) this.relay.restore(c);
    }
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + 3600_000);
    });
  }

  private wrap(ws: WebSocket): Conn | null {
    const hit = this.wrappers.get(ws);
    if (hit) return hit;
    const state = ws.deserializeAttachment() as ConnState | null;
    if (!state) return null;
    const conn: Conn = {
      state,
      send: (t) => ws.send(t),
      close: (code, reason) => ws.close(code, reason),
      // Pièce jointe limitée à 2 Kio : jetons de présence et recherche restent en RAM (renvoyés par le client).
      persist: () => ws.serializeAttachment({ ...conn.state, tokens: [], search: null }),
    };
    this.wrappers.set(ws, conn);
    return conn;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/admin/')) return this.admin(req);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    const port = Number(req.headers.get('cf-connecting-port'));
    const state = await this.relay.newState({
      ip: req.headers.get('cf-connecting-ip') ?? '0.0.0.0',
      port: Number.isFinite(port) && port > 0 ? port : null,
      host: url.host,
    });
    server.serializeAttachment({ ...state, tokens: [], search: null });
    const conn = this.wrap(server) as Conn;
    await this.relay.open(conn);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const conn = this.wrap(ws);
    if (!conn) return ws.close(4000, 'state');
    if (!this.relay.has(conn)) this.relay.restore(conn);
    await this.relay.message(conn, message);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const conn = this.wrap(ws);
    if (conn) await this.relay.closed(conn);
    this.wrappers.delete(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch {
      /* déjà fermée */
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws, 1011);
  }

  async alarm(): Promise<void> {
    await this.relay.maintenance();
    await this.ctx.storage.setAlarm(Date.now() + 3600_000);
  }
}

/** Journal légal : objet séparé, ajout seul, purge quotidienne au-delà d'un an. */
export class LegalLog extends DurableObject<Env> {
  private readonly log: SqlLegalStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.log = new SqlLegalStore(sqlDriver(ctx.storage.sql), env.LEGAL_LOG_PUBLIC_KEY || null);
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + 86_400_000);
    });
  }

  async append(e: LegalEvent): Promise<void> {
    await this.log.append(e);
  }

  async exportRows(from: number, to: number): Promise<LegalRow[]> {
    return this.log.export(from, to);
  }

  async alarm(): Promise<void> {
    this.log.purge(Date.now());
    await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
  }
}
