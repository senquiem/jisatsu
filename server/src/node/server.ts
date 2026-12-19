/**
 * Relais MiSide — version Node.js (VPS). Derrière Caddy (TLS automatique) : voir deploy/.
 *
 *  - WebSocket publique : chemin /ws (Caddy termine le TLS : wss://exemple.fr/ws)
 *  - /health : « ok »
 *  - API d'administration : 127.0.0.1:ADMIN_PORT uniquement (jamais exposée)
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { createAdminHandler } from '../core/admin';
import { SqlLegalStore } from '../core/legal';
import { originAllowed, parseOrigins } from '../core/origin';
import { DEFAULT_LIMITS, type Limits } from '../core/protocol';
import { aiConfigFromEnv, BotBrain, type BotBrainOptions } from '../core/bots';
import { Relay, type BotLimits, type Conn } from '../core/relay';
import { SqlRelayStore } from '../core/store';
import { coturnProvider, type TurnProvider } from '../core/turn';
import { openSqlite } from './sqlite';

export interface ServerConfig {
  port: number;
  bindHost: string;
  adminPort: number;
  dataDir: string;
  legalDir: string;
  ipHashSecret: string;
  adminToken: string;
  relayHost: string | null;
  trustProxy: boolean;
  requireTls: boolean;
  allowedOrigins: string[];
  legalPublicKey: string | null;
  turn: TurnProvider | null;
  limits?: Partial<Limits>;
  /** Personnages IA (API compatible OpenAI, Groq par défaut). Sans clé : désactivés. */
  ai?: (BotBrainOptions & Partial<BotLimits>) | null;
  now?: () => number;
  quiet?: boolean;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const turnUrls = (env.TURN_URLS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    port: Number(env.PORT ?? 8787),
    bindHost: env.BIND_HOST ?? '0.0.0.0',
    adminPort: Number(env.ADMIN_PORT ?? 8788),
    dataDir: env.DATA_DIR ?? './data',
    legalDir: env.LEGAL_DIR ?? './legal',
    ipHashSecret: env.IP_HASH_SECRET ?? '',
    adminToken: env.ADMIN_TOKEN ?? '',
    relayHost: env.RELAY_HOST || null,
    trustProxy: env.TRUST_PROXY === '1',
    requireTls: env.REQUIRE_TLS !== '0',
    allowedOrigins: parseOrigins(env.ALLOWED_ORIGINS),
    legalPublicKey: env.LEGAL_LOG_PUBLIC_KEY || null,
    ai: aiConfigFromEnv(env),
    turn: env.TURN_SECRET && turnUrls.length ? coturnProvider({ secret: env.TURN_SECRET, urls: turnUrls, ttlSec: Number(env.TURN_TTL ?? 600) }) : null,
  };
}

function clientAddress(req: IncomingMessage, trustProxy: boolean): { ip: string; port: number | null } {
  if (trustProxy) {
    // Caddy ajoute l'IP du client EN DERNIER : les valeurs précédentes peuvent être forgées.
    const xff = String(req.headers['x-forwarded-for'] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const port = Number(req.headers['x-real-port']);
    if (xff.length) return { ip: xff[xff.length - 1], port: Number.isFinite(port) && port > 0 ? port : null };
  }
  return { ip: req.socket.remoteAddress ?? '0.0.0.0', port: req.socket.remotePort ?? null };
}

export interface RunningServer {
  relay: Relay;
  port: number;
  adminPort: number;
  legal: SqlLegalStore;
  close(): Promise<void>;
}

export async function startServer(cfg: ServerConfig): Promise<RunningServer> {
  const log = cfg.quiet ? () => undefined : (m: string) => console.log(`[relay] ${m}`);
  const db = openSqlite(cfg.dataDir === ':memory:' ? ':memory:' : `${cfg.dataDir}/relay.db`);
  const legalDb = openSqlite(cfg.legalDir === ':memory:' ? ':memory:' : `${cfg.legalDir}/connection-log.db`);
  const store = new SqlRelayStore(db);
  const legal = new SqlLegalStore(legalDb, cfg.legalPublicKey);
  if (!cfg.legalPublicKey) log('⚠ LEGAL_LOG_PUBLIC_KEY absent : le journal légal est stocké en clair (voir README).');
  if (!cfg.turn) log('⚠ TURN non configuré (TURN_SECRET / TURN_URLS) : les inconnus ne pourront pas masquer leur IP.');

  const bots = cfg.ai ? new BotBrain({ ...cfg.ai, now: cfg.ai.now ?? cfg.now, log }) : null;
  if (bots?.enabled) log(`personnages IA actifs (${bots.model})`);
  else log('personnages IA désactivés (AI_API_KEY absente : « sudo miside-ia » pour l’ajouter)');
  const botLimits: Partial<BotLimits> = {};
  if (cfg.ai?.dailyMax) botLimits.dailyMax = cfg.ai.dailyMax;
  if (cfg.ai?.ipPer10Min) botLimits.ipPer10Min = cfg.ai.ipPer10Min;
  if (cfg.ai?.ipPerDay) botLimits.ipPerDay = cfg.ai.ipPerDay;
  if (cfg.ai?.connEverySec) botLimits.connEverySec = cfg.ai.connEverySec;
  if (cfg.ai?.connBurst) botLimits.connBurst = cfg.ai.connBurst;
  const relay = new Relay({ store, legal, turn: cfg.turn, ipHashSecret: cfg.ipHashSecret, host: cfg.relayHost, limits: cfg.limits, now: cfg.now, log, bots, botLimits });
  const limits = { ...DEFAULT_LIMITS, ...(cfg.limits ?? {}) };

  const http: Server = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }).end('MiSide relay');
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.maxFrameBytes, perMessageDeflate: false });

  http.on('upgrade', (req, socket, head) => {
    const reject = (code: number) => {
      socket.write(`HTTP/1.1 ${code} Refused\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/ws' && path !== '/') return reject(404);
    if (cfg.requireTls && cfg.trustProxy && req.headers['x-forwarded-proto'] !== 'https') return reject(426);
    if (!originAllowed(cfg.allowedOrigins, req.headers.origin)) return reject(403);
    wss.handleUpgrade(req, socket, head, (ws) => void attach(ws, req));
  });

  const live = new Set<WebSocket>();
  async function attach(ws: WebSocket, req: IncomingMessage): Promise<void> {
    const addr = clientAddress(req, cfg.trustProxy);
    const state = await relay.newState({ ...addr, host: String(req.headers.host ?? '') });
    const conn: Conn = {
      state,
      send: (t) => ws.send(t),
      close: (code, reason) => ws.close(code, reason),
      bufferedAmount: () => ws.bufferedAmount,
    };
    live.add(ws);
    let alive = true;
    ws.on('pong', () => (alive = true));
    const hb = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30_000);
    ws.on('message', (data, isBinary) => void relay.message(conn, isBinary ? new Uint8Array(data as Buffer) : (data as Buffer).toString('utf8')));
    // Délai d'authentification (le Durable Object, lui, balaie à chaque événement).
    const authTimer = setTimeout(() => {
      if (!state.authed) ws.close(4002, 'auth-timeout');
    }, limits.authTimeoutMs);
    ws.on('close', () => {
      clearTimeout(authTimer);
      clearInterval(hb);
      live.delete(ws);
      void relay.closed(conn);
    });
    ws.on('error', () => undefined);
    await relay.open(conn);
  }

  const admin = createAdminHandler({
    token: cfg.adminToken,
    store,
    now: cfg.now,
    kick: (id, ip) => relay.kick(id, ip),
    liveStats: () => relay.stats(),
    legalExport: (from, to) => legal.export(from, to),
  });
  const adminHttp = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 64 * 1024) return void res.writeHead(413).end();
      chunks.push(c as Buffer);
    }
    const r = await admin(
      new Request(`http://127.0.0.1${req.url ?? '/'}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
      }),
    );
    res.writeHead(r.status, Object.fromEntries(r.headers.entries())).end(await r.text());
  });

  await new Promise<void>((ok) => http.listen(cfg.port, cfg.bindHost, ok));
  await new Promise<void>((ok) => adminHttp.listen(cfg.adminPort, '127.0.0.1', ok));
  const maint = setInterval(() => {
    void relay.maintenance();
    try {
      legal.purge(Date.now());
    } catch (e) {
      log(`purge journal : ${(e as Error).message}`);
    }
  }, 3600_000);
  void relay.maintenance();

  const port = (http.address() as AddressInfo).port;
  const adminPort = (adminHttp.address() as AddressInfo).port;
  log(`écoute sur ${cfg.bindHost}:${port} (WebSocket /ws), admin sur 127.0.0.1:${adminPort}`);

  return {
    relay,
    port,
    adminPort,
    legal,
    async close() {
      clearInterval(maint);
      for (const ws of live) ws.terminate();
      await new Promise<void>((ok) => wss.close(() => ok()));
      await new Promise<void>((ok) => http.close(() => ok()));
      await new Promise<void>((ok) => adminHttp.close(() => ok()));
      await new Promise((r) => setTimeout(r, 20));
      db.close();
      legalDb.close();
    },
  };
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const cfg = configFromEnv();
  if (!cfg.ipHashSecret || cfg.ipHashSecret.length < 16) {
    console.error('IP_HASH_SECRET manquant (voir deploy/.env.example).');
    process.exit(1);
  }
  const srv = await startServer(cfg);
  const stop = () => void srv.close().then(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
