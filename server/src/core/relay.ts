/**
 * Cœur du relais MiSide, indépendant de la plateforme (Node `ws` ou Durable Object Cloudflare).
 *
 * Principes (minimisation des métadonnées, « à la Signal ») :
 *  - Le relais ne lit pas les enveloppes : il route un blob opaque vers UN destinataire (id).
 *    L'authenticité reste vérifiée de bout en bout par le destinataire (enveloppe signée).
 *  - Aucune diffusion : pas de liste « qui est en ligne ». La mise en relation aléatoire se fait
 *    dans une file côté serveur ; chaque client ne connaît que le pair qu'on lui attribue.
 *  - Ids éphémères (une clé par recherche) : une connexion 'eph' ne peut parler qu'aux pairs
 *    qu'on lui a attribués, et personne d'autre ne peut lui écrire.
 *  - Présence des amis : jetons aveugles HMAC(secret partagé entre deux amis, jour). Le relais
 *    signale « ce jeton est aussi détenu par quelqu'un d'autre » — il ne connaît ni les ids
 *    ni les liens (la connexion 'presence' utilise une clé jetable à chaque connexion).
 *  - Tout l'état de routage est en RAM. Persistant : file hors ligne chiffrée (30 j),
 *    signalements, bannissements. Journal légal séparé (IP/port/horodatage/id de connexion).
 */
import { BotBrain, PERSONAS, personaById, publicPersona } from './bots';
import { hmacSha256Hex, ID_RULE, ipKey, randomHex, verifySignature } from './crypto';
import type { LegalSink } from './legal';
import { authMessage, CLOSE, CONN_KINDS, DEFAULT_LIMITS, MODES, PROTOCOL_VERSION, REPORT_REASONS, type ConnKind, type Limits, type Mode } from './protocol';
import { Buckets } from './ratelimit';
import type { RelayStore } from './store';
import type { TurnProvider } from './turn';

/** État d'une connexion — sérialisable (attaché à la WebSocket dans le Durable Object). */
export interface ConnState {
  connId: string;
  ip: string;
  port: number | null;
  ipKey: string;
  ipHash: string;
  host: string;
  opened: number;
  nonce: string;
  authed: boolean;
  id: string | null;
  kind: ConnKind | null;
  /** Pairs attribués (connexions éphémères) : seuls autorisés à échanger avec elle. */
  peers: string[];
  search: { mode: Mode; textOnly: boolean } | null;
  tokens: string[];
  lastQid: number;
  /**
   * Ouverture inscrite au journal légal ? Seulement APRÈS les contrôles (débit, nombre, bannissement) :
   * une connexion refusée d'emblée n'écrit rien — sinon un flood remplirait un journal non effaçable.
   * La fermeture n'est journalisée que si l'ouverture l'a été.
   */
  logged: boolean;
}

export interface Conn {
  state: ConnState;
  send(text: string): void;
  close(code: number, reason: string): void;
  /** Sauvegarde de l'état (Durable Object : serializeAttachment). */
  persist?(): void;
  bufferedAmount?(): number;
}

export interface RelayOptions {
  store: RelayStore;
  legal: LegalSink;
  turn?: TurnProvider | null;
  /** Secret pour l'empreinte des IP (bannissements, limites) : HMAC, jamais l'IP en clair hors journal légal. */
  ipHashSecret: string;
  /** Domaine attendu dans le défi signé (sinon : en-tête Host de la connexion). */
  host?: string | null;
  limits?: Partial<Limits>;
  now?: () => number;
  log?: (msg: string) => void;
  /** Personnages IA (null / clé absente = désactivés : le client attend une vraie personne). */
  bots?: BotBrain | null;
  botLimits?: Partial<BotLimits>;
}

export interface BotLimits {
  /** Appels au modèle par jour (UTC), toutes IP confondues. */
  dailyMax: number;
  /** Messages à l'IA par IP : par 10 min et par jour. */
  ipPer10Min: number;
  ipPerDay: number;
  /** Par connexion : 1 message toutes les `connEverySec` s, rafale `connBurst`. */
  connEverySec: number;
  connBurst: number;
}

export const DEFAULT_BOT_LIMITS: BotLimits = { dailyMax: 900, ipPer10Min: 60, ipPerDay: 400, connEverySec: 2, connBurst: 6 };

interface Frame {
  t?: unknown;
  [k: string]: unknown;
}

const TOKEN_RULE = /^[0-9a-f]{32,64}$/;
const REF_RULE = /^[A-Za-z0-9_-]{1,32}$/;

export class Relay {
  readonly limits: Limits;
  private readonly store: RelayStore;
  private readonly legal: LegalSink;
  private readonly turn: TurnProvider | null;
  private readonly secret: string;
  private readonly host: string | null;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  private readonly conns = new Set<Conn>();
  private readonly byId = new Map<string, Set<Conn>>();
  private readonly perIp = new Map<string, number>();
  private readonly queues = new Map<string, Conn[]>();
  private readonly tokens = new Map<string, Set<Conn>>();
  /** id → empreinte d'IP, RAM seulement, 24 h : permet de bannir l'IP d'un id signalé. */
  private readonly recentIp = new Map<string, { ipHash: string; ts: number }>();
  private readonly senderDaily = new Map<string, { day: number; n: number }>();
  /** Dépôts hors ligne par IP et par jour (RAM) : la rotation de clés ne contourne pas le quota. */
  private readonly ipDaily = new Map<string, { day: number; n: number; bytes: number }>();
  /** Occupation totale de la file hors ligne, relue en base au plus toutes les minutes. */
  private queueBytes: number | null = null;
  private queueBytesAt = 0;
  private queueDropped = 0;
  /**
   * Mises en relation récentes, par empreinte d'IP (RAM, ~5 min après la fin) : permet d'exclure un inconnu
   * même depuis une nouvelle connexion (le client change de clé éphémère à chaque recherche).
   */
  private readonly recentMatches = new Map<string, Array<{ peer: string; peerIp: string; ts: number }>>();
  /** Exclusions de mise en relation (empreinte d'IP → empreinte d'IP → fin), copie RAM de la table `avoid`. */
  private readonly avoidCache = new Map<string, Map<string, number>>();
  private avoidLoaded: Promise<void> | null = null;
  private readonly chains = new WeakMap<Conn, Promise<void>>();
  private readonly strikes = new WeakMap<Conn, number>();

  private readonly connRate: Buckets;
  private readonly authFail: Buckets;
  private readonly msgRate: Buckets;
  private readonly ipMsgRate: Buckets;
  private readonly searchRate: Buckets;
  private readonly turnRate: Buckets;
  private readonly turnIpRate: Buckets;
  private readonly presenceRate: Buckets;
  private readonly reportRate: Buckets;
  private readonly reportIpRate: Buckets;
  private readonly avoidRate: Buckets;
  private lastSweep = 0;

  private readonly bots: BotBrain | null;
  private readonly botLimits: BotLimits;
  private readonly botConnRate: Buckets;
  private readonly botIpRate: Buckets;
  private readonly botIpDaily = new Map<string, { day: number; n: number }>();
  private botDay = { day: 0, n: 0 };
  private readonly botBusy = new Set<string>();
  private botRateLimited = 0;
  private botSessions = 0;

  constructor(opts: RelayOptions) {
    this.limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
    this.store = opts.store;
    this.legal = opts.legal;
    this.turn = opts.turn ?? null;
    this.secret = opts.ipHashSecret;
    this.host = opts.host ? opts.host.toLowerCase() : null;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => undefined);
    if (!this.secret || this.secret.length < 16) throw new Error('IP_HASH_SECRET manquant ou trop court (≥ 16 caractères)');
    const L = this.limits;
    this.connRate = new Buckets(L.connRatePerSec, L.connBurst);
    this.authFail = new Buckets(1 / 60, L.authFailBurst);
    this.msgRate = new Buckets(L.msgRatePerSec, L.msgBurst);
    this.ipMsgRate = new Buckets(L.ipMsgRatePerSec, L.ipMsgBurst);
    this.searchRate = new Buckets(L.searchRatePerSec, L.searchRatePerSec * 3);
    this.turnRate = new Buckets(L.turnPerMinute / 60, L.turnPerMinute);
    this.turnIpRate = new Buckets(L.turnPerIpPer10Min / 600, L.turnPerIpPer10Min);
    this.presenceRate = new Buckets(L.presencePerMinute / 60, L.presencePerMinute);
    this.reportRate = new Buckets(L.reportsPer10Min / 600, L.reportsPer10Min);
    this.reportIpRate = new Buckets(L.reportsPerIpPerDay / 86400, L.reportsPerIpPerDay);
    this.avoidRate = new Buckets(L.avoidPer10Min / 600, L.avoidPer10Min);
    this.bots = opts.bots ?? null;
    this.botLimits = { ...DEFAULT_BOT_LIMITS, ...(opts.botLimits ?? {}) };
    const B = this.botLimits;
    this.botConnRate = new Buckets(1 / B.connEverySec, B.connBurst);
    this.botIpRate = new Buckets(B.ipPer10Min / 600, B.ipPer10Min);
  }

  /* ── cycle de vie ──────────────────────────────────────────────────────── */

  /** Crée l'état d'une nouvelle connexion (à attacher à la socket). */
  async newState(info: { ip: string; port: number | null; host: string }): Promise<ConnState> {
    const k = ipKey(info.ip || '0.0.0.0');
    return {
      connId: randomHex(12),
      ip: info.ip,
      port: info.port,
      ipKey: k,
      ipHash: (await hmacSha256Hex(this.secret, `ip|${k}`)).slice(0, 32),
      host: (this.host ?? info.host ?? '').toLowerCase(),
      opened: this.now(),
      nonce: randomHex(32),
      authed: false,
      id: null,
      kind: null,
      peers: [],
      search: null,
      tokens: [],
      lastQid: 0,
      logged: false,
    };
  }

  /** Nouvelle connexion : limites par IP, bannissement d'IP, PUIS journal légal, puis défi. */
  async open(conn: Conn): Promise<void> {
    const s = conn.state;
    const now = this.now();
    this.sweep(now);
    this.conns.add(conn);
    this.perIp.set(s.ipKey, (this.perIp.get(s.ipKey) ?? 0) + 1);
    // Refus d'emblée (rien n'est écrit au journal légal pour ces connexions).
    if (!this.connRate.take(s.ipKey, now)) return this.kill(conn, CLOSE.rate, 'rate');
    if ((this.perIp.get(s.ipKey) ?? 0) > this.limits.maxConnsPerIp) return this.kill(conn, CLOSE.tooMany, 'too-many');
    if (!this.authFail.peek(s.ipKey, now)) return this.kill(conn, CLOSE.rate, 'auth-failures');
    if (await this.store.isBanned(null, s.ipHash, now)) return this.kill(conn, CLOSE.banned, 'banned');
    if (!this.conns.has(conn)) return; // fermée pendant la vérification
    // Marqué AVANT l'écriture : si la socket se ferme pendant l'écriture, closed() journalise la fin.
    s.logged = true;
    await this.legalAppend({ ts: now, ev: 'open', connId: s.connId, ip: s.ip, port: s.port });
    if (!this.conns.has(conn)) return;
    this.send(conn, { t: 'challenge', v: PROTOCOL_VERSION, nonce: s.nonce });
    conn.persist?.();
  }

  /**
   * Durable Object réveillé après hibernation : on réenregistre les connexions authentifiées
   * (la RAM a été perdue ; files d'attente et jetons sont renvoyés périodiquement par les clients).
   */
  restore(conn: Conn): void {
    if (this.conns.has(conn)) return;
    // État sérialisé avant l'ajout de `logged` : l'ouverture avait toujours été journalisée.
    if ((conn.state as Partial<ConnState>).logged === undefined) conn.state.logged = true;
    this.conns.add(conn);
    this.perIp.set(conn.state.ipKey, (this.perIp.get(conn.state.ipKey) ?? 0) + 1);
    conn.state.search = null;
    conn.state.tokens = [];
    if (conn.state.authed && conn.state.id) this.index(conn);
  }

  has(conn: Conn): boolean {
    return this.conns.has(conn);
  }

  message(conn: Conn, data: string | ArrayBuffer | Uint8Array): Promise<void> {
    const prev = this.chains.get(conn) ?? Promise.resolve();
    const next = prev.then(() => this.handle(conn, data)).catch((e: unknown) => this.log(`erreur: ${(e as Error)?.message ?? e}`));
    this.chains.set(conn, next);
    return next;
  }

  async closed(conn: Conn): Promise<void> {
    if (!this.conns.has(conn)) return;
    this.conns.delete(conn);
    const s = conn.state;
    const n = (this.perIp.get(s.ipKey) ?? 1) - 1;
    if (n <= 0) this.perIp.delete(s.ipKey);
    else this.perIp.set(s.ipKey, n);
    this.unqueue(conn);
    this.setTokens(conn, []);
    if (s.kind === 'eph') this.touchMatches(s, this.now());
    if (s.id) {
      const set = this.byId.get(s.id);
      set?.delete(conn);
      if (set && !set.size) this.byId.delete(s.id);
    }
    if (s.logged) await this.legalAppend({ ts: this.now(), ev: 'close', connId: s.connId, ip: s.ip, port: s.port, subject: s.id ?? undefined, kind: s.kind ?? undefined });
  }

  /** Coupe toutes les connexions d'un id et/ou d'une empreinte d'IP (bannissement). */
  kick(id: string | null, ipHash: string | null): number {
    let n = 0;
    for (const c of [...this.conns]) {
      if ((id && c.state.id === id) || (ipHash && c.state.ipHash === ipHash)) {
        this.kill(c, CLOSE.kicked, 'banned');
        n++;
      }
    }
    return n;
  }

  /** Tâche périodique (toutes les heures) : purge des données expirées. */
  async maintenance(): Promise<void> {
    const now = this.now();
    await this.store.purge(now, this.limits.reportTtlMs);
    this.sweep(now, true);
  }

  stats(): { connections: number; ids: number; searching: number; presenceTokens: number; queueDropped: number; bots: object } {
    let searching = 0;
    for (const q of this.queues.values()) searching += q.length;
    const day = Math.floor(this.now() / 86_400_000);
    // Compteurs uniquement : jamais de contenu, de pseudo ni d'IP.
    const bots = {
      enabled: !!this.bots?.enabled,
      model: this.bots?.enabled ? this.bots.model : null,
      requestsToday: this.botDay.day === day ? this.botDay.n : 0,
      dailyMax: this.botLimits.dailyMax,
      sessions: this.botSessions,
      rateLimited: this.botRateLimited,
      ...(this.bots?.counters ?? {}),
    };
    return { connections: this.conns.size, ids: this.byId.size, searching, presenceTokens: this.tokens.size, queueDropped: this.queueDropped, bots };
  }

  /** Personnages IA disponibles maintenant (clé configurée et plafond du jour non atteint). */
  private botsOn(now: number): boolean {
    if (!this.bots?.enabled) return false;
    const day = Math.floor(now / 86_400_000);
    return !(this.botDay.day === day && this.botDay.n >= this.botLimits.dailyMax);
  }

  /** Nettoyage : connexions jamais authentifiées, mémoires temporaires. */
  sweep(now: number, force = false): void {
    if (!force && now - this.lastSweep < 5000) return;
    this.lastSweep = now;
    for (const c of [...this.conns]) if (!c.state.authed && now - c.state.opened > this.limits.authTimeoutMs) this.kill(c, CLOSE.authTimeout, 'auth-timeout');
    for (const [id, r] of this.recentIp) if (now - r.ts > this.limits.recentIpTtlMs) this.recentIp.delete(id);
    const day = Math.floor(now / 86_400_000);
    for (const [id, d] of this.senderDaily) if (d.day !== day) this.senderDaily.delete(id);
    for (const [k, d] of this.ipDaily) if (d.day !== day) this.ipDaily.delete(k);
    for (const [k, d] of this.botIpDaily) if (d.day !== day) this.botIpDaily.delete(k);
    for (const [k, list] of this.recentMatches) {
      const keep = list.filter((e) => now - e.ts <= this.limits.avoidWindowMs);
      if (keep.length) this.recentMatches.set(k, keep);
      else this.recentMatches.delete(k);
    }
    if (force) {
      for (const b of [this.botConnRate, this.botIpRate, this.connRate, this.authFail, this.msgRate, this.ipMsgRate, this.searchRate, this.turnRate, this.turnIpRate, this.presenceRate, this.reportRate, this.reportIpRate, this.avoidRate]) b.sweep(now);
      for (const [a, m] of this.avoidCache) {
        for (const [b, until] of m) if (until <= now) m.delete(b);
        if (!m.size) this.avoidCache.delete(a);
      }
      this.queueBytes = null; // relu au prochain dépôt
    }
  }

  /* ── traitement des trames ─────────────────────────────────────────────── */

  private async handle(conn: Conn, data: string | ArrayBuffer | Uint8Array): Promise<void> {
    if (!this.conns.has(conn)) return;
    const s = conn.state;
    const now = this.now();
    this.sweep(now);
    if (typeof data !== 'string') return this.kill(conn, CLOSE.badFrame, 'text-only');
    if (data.length > this.limits.maxFrameBytes) return this.kill(conn, CLOSE.tooLarge, 'too-large');
    if (!this.msgRate.take(s.connId, now) || !this.ipMsgRate.take(s.ipKey, now)) return this.strike(conn, 'rate');
    let m: Frame;
    try {
      m = JSON.parse(data) as Frame;
    } catch {
      return this.kill(conn, CLOSE.badFrame, 'bad-json');
    }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return this.kill(conn, CLOSE.badFrame, 'bad-frame');

    if (!s.authed) {
      if (m.t !== 'auth') return this.authFailed(conn, now, 'auth-required');
      return this.auth(conn, m, now);
    }
    switch (m.t) {
      case 'send':
        return this.route(conn, m, now);
      case 'search':
        return this.search(conn, m, now);
      case 'unsearch':
        this.unqueue(conn);
        s.search = null;
        return;
      case 'presence':
        return this.presence(conn, m, now);
      case 'turn':
        return this.turnCreds(conn, now);
      case 'report':
        return this.report(conn, m, now);
      case 'avoid':
        return this.avoid(conn, m, now);
      case 'got':
        return this.got(conn, m, now);
      case 'bot':
        return this.botChat(conn, m, now);
      case 'ping':
        return this.send(conn, { t: 'pong' });
      default:
        return this.err(conn, 'unknown-type');
    }
  }

  private async auth(conn: Conn, m: Frame, now: number): Promise<void> {
    const s = conn.state;
    const kind = m.kind as ConnKind;
    if (!s.logged) return this.kill(conn, CLOSE.authFailed, 'auth-failed'); // défi jamais envoyé
    if (!CONN_KINDS.includes(kind) || typeof m.pub !== 'string' || typeof m.sig !== 'string' || !s.nonce) return this.authFailed(conn, now);
    const nonce = s.nonce;
    s.nonce = ''; // usage unique
    const id = await verifySignature(m.pub, authMessage(s.host, kind, nonce), m.sig);
    if (!id) return this.authFailed(conn, now);
    const existing = this.byId.get(id);
    if (existing && [...existing].some((c) => c.state.kind !== kind)) return this.authFailed(conn, now);
    if (existing && existing.size >= this.limits.maxConnsPerId) return this.kill(conn, CLOSE.tooMany, 'too-many-for-id');
    const ban = await this.store.isBanned(id, s.ipHash, now);
    if (ban) return this.kill(conn, CLOSE.banned, 'banned');
    if (!this.conns.has(conn)) return;
    s.authed = true;
    s.id = id;
    s.kind = kind;
    this.index(conn);
    if (kind !== 'presence') this.recentIp.set(id, { ipHash: s.ipHash, ts: now });
    await this.legalAppend({ ts: now, ev: 'auth', connId: s.connId, ip: s.ip, port: s.port, subject: id, kind });
    this.send(conn, { t: 'ready', id, kind, maxEnvelope: this.limits.maxEnvelopeBytes });
    conn.persist?.();
    if (kind === 'main') await this.deliverQueued(conn, now);
  }

  /** Échec d'authentification : compté par IP ; au-delà de la rafale, open() refuse les nouvelles connexions. */
  private authFailed(conn: Conn, now: number, reason = 'auth-failed'): void {
    this.authFail.take(conn.state.ipKey, now);
    this.kill(conn, CLOSE.authFailed, reason);
  }

  private index(conn: Conn): void {
    const id = conn.state.id as string;
    let set = this.byId.get(id);
    if (!set) this.byId.set(id, (set = new Set()));
    set.add(conn);
  }

  /**
   * Routage 1:1 d'une enveloppe opaque.
   *
   * L'accusé est TOUJOURS {status:'accepted'}, que le destinataire soit en ligne, hors ligne, que
   * l'enveloppe ait été mise en file ou jetée (file pleine, quota) : sinon n'importe qui connaissant
   * un id saurait en temps réel s'il est connecté (contournement des jetons de présence aveugles).
   * Les seules erreurs renvoyées portent sur la trame de l'expéditeur lui-même (forme, taille, droits).
   */
  private async route(conn: Conn, m: Frame, now: number): Promise<void> {
    const s = conn.state;
    const ref = typeof m.ref === 'string' && REF_RULE.test(m.ref) ? m.ref : undefined;
    if (s.kind === 'presence') return this.err(conn, 'forbidden', ref);
    const to = m.to;
    if (typeof to !== 'string' || !ID_RULE.test(to) || to === s.id) return this.err(conn, 'bad-recipient', ref);
    if (!m.env || typeof m.env !== 'object') return this.err(conn, 'bad-envelope', ref);
    const env = JSON.stringify(m.env);
    if (env.length > this.limits.maxEnvelopeBytes) return this.err(conn, 'too-large', ref);
    // Plafond des enveloppes à stocker : vérifié avant de savoir si le destinataire est là (pas d'oracle).
    const wantStore = m.store === true && s.kind === 'main';
    if (wantStore && env.length > this.limits.storedEnvelopeMaxBytes) return this.err(conn, 'too-large', ref);
    // Une connexion éphémère ne parle qu'à ses pairs attribués (état propre à l'expéditeur : pas d'oracle).
    if (s.kind === 'eph' && !s.peers.includes(to)) return this.err(conn, 'forbidden', ref);
    const accepted = () => this.send(conn, { t: 'ack', ref, status: 'accepted' });
    const targets = [...(this.byId.get(to) ?? [])].filter((c) => c.state.kind !== 'presence');
    // Éphémère en ligne qui n'a pas été apparié avec l'expéditeur : jeté en silence.
    if (targets.some((c) => c.state.kind === 'eph') && !(s.kind === 'eph' && targets.every((c) => c.state.peers.includes(s.id as string)))) {
      return accepted();
    }
    if (targets.length) {
      const frame = `{"t":"msg","from":"${s.id}","env":${env}}`;
      for (const c of targets) this.sendRaw(c, frame);
      return accepted();
    }
    if (wantStore) {
      if (await this.enqueue(s, to, env, now)) {
        // Le destinataire s'est peut-être connecté pendant l'écriture.
        for (const c of this.byId.get(to) ?? []) if (c.state.kind === 'main') await this.deliverQueued(c, now);
      } else this.queueDropped++;
    }
    return accepted();
  }

  /** Dépôt dans la file hors ligne, sous tous les plafonds. false = jeté (sans le dire à l'expéditeur). */
  private async enqueue(s: ConnState, to: string, env: string, now: number): Promise<boolean> {
    const L = this.limits;
    const day = Math.floor(now / 86_400_000);
    const d = this.senderDaily.get(s.id as string);
    const count = d && d.day === day ? d.n : 0;
    if (count >= L.queueMaxPerSenderPerDay) return false;
    const ipd = this.ipDaily.get(s.ipKey);
    const ip = ipd && ipd.day === day ? ipd : { day, n: 0, bytes: 0 };
    if (ip.n >= L.queueMaxPerIpPerDay || ip.bytes + env.length > L.queueMaxBytesPerIpPerDay) return false;
    if (this.queueBytes === null || now - this.queueBytesAt > 60_000) {
      this.queueBytes = await this.store.queueTotalBytes();
      this.queueBytesAt = now;
    }
    if (this.queueBytes + env.length > L.queueMaxTotalBytes) return false;
    const r = await this.store.queuePut(to, s.id as string, env, now, now + L.queueTtlMs, {
      maxCount: L.queueMaxPerRecipient,
      maxBytes: L.queueMaxBytesPerRecipient,
      maxPerPair: L.queueMaxPerPair,
    });
    if (r !== 'ok') return false;
    this.senderDaily.set(s.id as string, { day, n: count + 1 });
    this.ipDaily.set(s.ipKey, { day, n: ip.n + 1, bytes: ip.bytes + env.length });
    this.queueBytes = (this.queueBytes ?? 0) + env.length;
    return true;
  }

  private async deliverQueued(conn: Conn, now: number): Promise<void> {
    const s = conn.state;
    if (!s.id) return;
    const rows = await this.store.queueTake(s.id, s.lastQid, this.limits.queueBatch, now);
    for (const r of rows) {
      this.sendRaw(conn, `{"t":"msg","from":"${r.sender}","env":${r.env},"queued":true,"qid":${r.qid},"ts":${r.ts}}`);
      s.lastQid = Math.max(s.lastQid, r.qid);
    }
    if (rows.length) conn.persist?.();
  }

  private async got(conn: Conn, m: Frame, now: number): Promise<void> {
    const s = conn.state;
    if (s.kind !== 'main' || !Array.isArray(m.qids)) return;
    const qids = m.qids.filter((q): q is number => Number.isSafeInteger(q) && (q as number) > 0).slice(0, 500);
    await this.store.queueAck(s.id as string, qids);
    if (qids.length && qids.includes(s.lastQid)) await this.deliverQueued(conn, now);
  }

  /* ── mise en relation aléatoire ────────────────────────────────────────── */

  private async search(conn: Conn, m: Frame, now: number): Promise<void> {
    const s = conn.state;
    if (s.kind !== 'eph') return this.err(conn, 'forbidden');
    if (!this.searchRate.take(s.connId, now)) return; // relances trop fréquentes : ignorées
    const mode = m.mode as Mode;
    if (!MODES.includes(mode)) return this.err(conn, 'bad-mode');
    await this.loadAvoid();
    if (!this.conns.has(conn)) return;
    const textOnly = m.textOnly === true;
    const key = `${mode}|${textOnly ? 1 : 0}`;
    if (s.search && `${s.search.mode}|${s.search.textOnly ? 1 : 0}` !== key) this.unqueue(conn);
    s.search = { mode, textOnly };
    const q = this.queues.get(key) ?? [];
    this.queues.set(key, q);
    for (let i = 0; i < q.length; i++) {
      const other = q[i];
      if (other === conn) continue;
      const o = other.state;
      if (!this.conns.has(other) || !o.search) {
        q.splice(i--, 1);
        continue;
      }
      if (o.id === s.id || s.peers.includes(o.id as string) || o.peers.includes(s.id as string)) continue;
      // Exclusion après signalement / blocage (entre empreintes d'IP, 24 h, symétrique).
      if (this.isAvoided(s.ipHash, o.ipHash, now)) continue;
      q.splice(i, 1);
      const self = q.indexOf(conn);
      if (self >= 0) q.splice(self, 1);
      s.search = null;
      o.search = null;
      s.peers = [...s.peers, o.id as string].slice(-this.limits.maxPeersPerEph);
      o.peers = [...o.peers, s.id as string].slice(-this.limits.maxPeersPerEph);
      this.rememberMatch(s.ipHash, o.id as string, o.ipHash, now);
      this.rememberMatch(o.ipHash, s.id as string, s.ipHash, now);
      this.send(conn, { t: 'match', peer: o.id, mode, textOnly });
      this.send(other, { t: 'match', peer: s.id, mode, textOnly });
      conn.persist?.();
      other.persist?.();
      return;
    }
    if (!q.includes(conn)) {
      if (q.length >= this.limits.maxQueueLength) return this.err(conn, 'busy');
      q.push(conn);
      // Personne d'autre ne cherche : le client peut proposer un personnage IA (il reste dans la file
      // et sera apparié dès qu'une vraie personne arrive).
      const bots = this.botsOn(now);
      this.send(conn, bots ? { t: 'alone', bots, personas: PERSONAS.map(publicPersona) } : { t: 'alone', bots });
    }
  }

  /* ── personnages IA ────────────────────────────────────────────────────── */

  /**
   * {t:'bot', persona, history:[{r:'u'|'b', c}], ref, start?} → {t:'bot-reply', ref, parts, end?}
   * Sans état côté serveur : le client renvoie l'historique (plafonné ici). Rien n'est journalisé.
   * Réponse envoyée de façon asynchrone : les autres trames de la connexion ne l'attendent pas.
   */
  private botChat(conn: Conn, m: Frame, now: number): void {
    const s = conn.state;
    const ref = typeof m.ref === 'string' && REF_RULE.test(m.ref) ? m.ref : undefined;
    // Uniquement depuis une connexion éphémère (clé jetable) : jamais liée à l'identité long terme.
    if (s.kind !== 'eph') return this.err(conn, 'forbidden', ref);
    const brain = this.bots;
    if (!brain?.enabled) return this.err(conn, 'bot-off', ref);
    const persona = personaById(m.persona);
    if (!persona) return this.err(conn, 'bad-persona', ref);
    const history = BotBrain.sanitize(m.history);
    if (!history) return this.err(conn, 'bad-history', ref);
    if (this.botBusy.has(s.connId)) return this.err(conn, 'bot-busy', ref);
    const L = this.botLimits;
    const day = Math.floor(now / 86_400_000);
    if (this.botDay.day !== day) this.botDay = { day, n: 0 };
    if (this.botDay.n >= L.dailyMax) return this.err(conn, 'bot-limit', ref);
    const ipd = this.botIpDaily.get(s.ipKey);
    const ipN = ipd && ipd.day === day ? ipd.n : 0;
    if (ipN >= L.ipPerDay || !this.botConnRate.take(s.connId, now) || !this.botIpRate.take(s.ipKey, now)) {
      this.botRateLimited++;
      return this.err(conn, 'bot-rate', ref);
    }
    this.botIpDaily.set(s.ipKey, { day, n: ipN + 1 });
    this.botDay.n++;
    if (history.length === 1) this.botSessions++;
    this.botBusy.add(s.connId);
    void brain
      .reply(persona, history)
      .then((r) => {
        if (r.kind === 'down') return this.err(conn, 'bot-down', ref);
        if (this.conns.has(conn)) this.send(conn, r.end ? { t: 'bot-reply', ref, parts: r.parts, end: true } : { t: 'bot-reply', ref, parts: r.parts });
      })
      .catch(() => this.err(conn, 'bot-error', ref))
      .finally(() => this.botBusy.delete(s.connId));
  }

  private unqueue(conn: Conn): void {
    const srch = conn.state.search;
    if (!srch) return;
    const q = this.queues.get(`${srch.mode}|${srch.textOnly ? 1 : 0}`);
    const i = q ? q.indexOf(conn) : -1;
    if (q && i >= 0) q.splice(i, 1);
  }

  /* ── exclusions de mise en relation (signalement / blocage d'un inconnu) ── */

  private rememberMatch(ipHash: string, peer: string, peerIp: string, now: number): void {
    const list = this.recentMatches.get(ipHash) ?? [];
    list.push({ peer, peerIp, ts: now });
    this.recentMatches.set(ipHash, list.slice(-64));
  }

  /** Fin de connexion éphémère : le délai de grâce de ses mises en relation repart de maintenant. */
  private touchMatches(s: ConnState, now: number): void {
    for (const e of this.recentMatches.get(s.ipHash) ?? []) if (s.peers.includes(e.peer)) e.ts = now;
    for (const p of s.peers) {
      const peerIp = this.recentMatches.get(s.ipHash)?.find((e) => e.peer === p)?.peerIp;
      for (const e of (peerIp && this.recentMatches.get(peerIp)) || []) if (e.peer === s.id) e.ts = now;
    }
  }

  /**
   * Empreinte d'IP d'un inconnu que cette connexion (ou une autre de la même IP, peu avant) a rencontré ;
   * null s'il n'y a pas eu de mise en relation : on n'exclut que ses propres rencontres.
   */
  private matchedPeerIp(s: ConnState, target: string, now: number): string | null {
    const hit = (this.recentMatches.get(s.ipHash) ?? []).filter((e) => e.peer === target).pop();
    if (hit && (now - hit.ts <= this.limits.avoidWindowMs || s.peers.includes(target))) return hit.peerIp;
    if (s.peers.includes(target)) return this.recentIp.get(target)?.ipHash ?? null;
    return null;
  }

  private async loadAvoid(): Promise<void> {
    if (!this.avoidLoaded) {
      this.avoidLoaded = (async () => {
        for (const r of await this.store.avoidList(this.now())) this.cacheAvoid(r.a, r.b, r.until);
      })().catch((e: unknown) => {
        this.avoidLoaded = null;
        this.log(`exclusions : ${(e as Error)?.message ?? e}`);
      });
    }
    await this.avoidLoaded;
  }

  private cacheAvoid(a: string, b: string, until: number): void {
    for (const [x, y] of [
      [a, b],
      [b, a],
    ]) {
      let m = this.avoidCache.get(x);
      if (!m) this.avoidCache.set(x, (m = new Map()));
      m.delete(y);
      m.set(y, until);
      // Plafond par IP : l'exclusion la plus ancienne saute (Map = ordre d'insertion).
      while (m.size > this.limits.avoidMaxPerIp) m.delete(m.keys().next().value as string);
    }
  }

  private isAvoided(a: string, b: string, now: number): boolean {
    const until = this.avoidCache.get(a)?.get(b);
    return until !== undefined && until > now;
  }

  /** Enregistre l'exclusion entre deux empreintes d'IP (même IP — CGNAT — : impossible sans tout bloquer, ignorée). */
  private async addAvoid(a: string, b: string, now: number): Promise<void> {
    if (a === b) return;
    await this.loadAvoid();
    const until = now + this.limits.avoidTtlMs;
    this.cacheAvoid(a, b, until);
    await this.store.avoidAdd(a, b, until, now, this.limits.avoidMaxPerIp);
  }

  private async avoid(conn: Conn, m: Frame, now: number): Promise<void> {
    const s = conn.state;
    const ref = typeof m.ref === 'string' && REF_RULE.test(m.ref) ? m.ref : undefined;
    if (s.kind === 'presence') return this.err(conn, 'forbidden', ref);
    const target = m.target;
    if (typeof target !== 'string' || !ID_RULE.test(target)) return this.err(conn, 'bad-target', ref);
    if (!this.avoidRate.take(s.ipHash, now)) return this.err(conn, 'rate', ref);
    const peerIp = this.matchedPeerIp(s, target, now);
    if (!peerIp) return this.err(conn, 'bad-target', ref);
    await this.addAvoid(s.ipHash, peerIp, now);
    this.send(conn, { t: 'avoid-ok', ref, target });
  }

  /* ── présence entre amis (jetons aveugles) ─────────────────────────────── */

  private presence(conn: Conn, m: Frame, now: number): void {
    const s = conn.state;
    // Jetons uniquement sur la connexion « presence » (clé jetable) : jamais liés à un id long terme.
    if (s.kind !== 'presence') return this.err(conn, 'forbidden');
    if (!Array.isArray(m.tokens)) return this.err(conn, 'bad-tokens');
    if (!this.presenceRate.take(s.connId, now)) return this.err(conn, 'rate');
    const list = [...new Set(m.tokens.filter((t): t is string => typeof t === 'string' && TOKEN_RULE.test(t)))].slice(0, this.limits.maxPresenceTokens);
    this.setTokens(conn, list);
  }

  private holders(token: string, except: Conn): Conn[] {
    return [...(this.tokens.get(token) ?? [])].filter((c) => c !== except && c.state.id !== except.state.id);
  }

  private setTokens(conn: Conn, next: string[]): void {
    const prev = new Set(conn.state.tokens);
    const want = new Set(next);
    for (const t of prev) {
      if (want.has(t)) continue;
      const set = this.tokens.get(t);
      set?.delete(conn);
      if (set && !set.size) this.tokens.delete(t);
      // Les autres détenteurs : leur ami n'est plus là (s'il n'a pas d'autre connexion avec ce jeton).
      for (const other of set ?? []) if (this.holders(t, other).length === 0) this.send(other, { t: 'presence', token: t, online: false });
    }
    for (const t of want) {
      if (prev.has(t)) continue;
      let set = this.tokens.get(t);
      if (!set) this.tokens.set(t, (set = new Set()));
      const others = this.holders(t, conn);
      set.add(conn);
      if (others.length) {
        this.send(conn, { t: 'presence', token: t, online: true });
        for (const o of others) this.send(o, { t: 'presence', token: t, online: true });
      }
    }
    conn.state.tokens = [...want];
  }

  /* ── TURN ──────────────────────────────────────────────────────────────── */

  private async turnCreds(conn: Conn, now: number): Promise<void> {
    if (conn.state.kind === 'presence') return this.err(conn, 'forbidden');
    if (!this.turn) return this.err(conn, 'turn-unavailable');
    // Par connexion ET par IP : ouvrir des dizaines de connexions éphémères ne multiplie pas les identifiants.
    if (!this.turnRate.take(conn.state.connId, now) || !this.turnIpRate.take(conn.state.ipKey, now)) return this.err(conn, 'rate');
    try {
      const r = await this.turn.issue(now);
      this.send(conn, { t: 'turn', iceServers: r.iceServers, ttl: r.ttl });
    } catch (e) {
      this.log(`turn: ${(e as Error).message}`);
      this.err(conn, 'turn-unavailable');
    }
  }

  /* ── signalements ──────────────────────────────────────────────────────── */

  private async report(conn: Conn, m: Frame, now: number): Promise<void> {
    const s = conn.state;
    const ref = typeof m.ref === 'string' && REF_RULE.test(m.ref) ? m.ref : undefined;
    if (s.kind === 'presence') return this.err(conn, 'forbidden', ref);
    const reported = m.reported;
    const reason = m.reason as (typeof REPORT_REASONS)[number];
    if (typeof reported !== 'string' || !ID_RULE.test(reported) || reported === s.id) return this.err(conn, 'bad-report', ref);
    if (!REPORT_REASONS.includes(reason)) return this.err(conn, 'bad-reason', ref);
    const details = typeof m.details === 'string' ? m.details.slice(0, this.limits.maxReportDetails) : null;
    let evidence: string | null = null;
    if (m.evidence !== undefined && m.evidence !== null) {
      evidence = JSON.stringify(m.evidence);
      if (evidence.length > this.limits.maxEvidenceBytes) return this.err(conn, 'too-large', ref);
    }
    if (!this.reportRate.take(s.connId, now) || !this.reportIpRate.take(s.ipKey, now)) return this.err(conn, 'rate', ref);
    const id = randomHex(8);
    await this.store.reportAdd({
      ref: id,
      ts: now,
      reporter: s.id as string,
      reported,
      reason,
      details,
      evidence,
      reportedIpHash: this.recentIp.get(reported)?.ipHash ?? null,
      wasPeer: s.peers.includes(reported),
    });
    // Signaler un inconnu, c'est aussi ne plus jamais lui être présenté (24 h, entre IP).
    if (s.kind === 'eph') {
      const peerIp = this.matchedPeerIp(s, reported, now);
      if (peerIp) await this.addAvoid(s.ipHash, peerIp, now);
    }
    this.send(conn, { t: 'report-ok', ref, id });
  }

  /* ── utilitaires ───────────────────────────────────────────────────────── */

  private async legalAppend(e: Parameters<LegalSink['append']>[0]): Promise<void> {
    try {
      await this.legal.append(e);
    } catch (err) {
      this.log(`journal légal : ${(err as Error).message}`);
    }
  }

  private send(conn: Conn, obj: object): void {
    this.sendRaw(conn, JSON.stringify(obj));
  }

  private sendRaw(conn: Conn, text: string): void {
    if ((conn.bufferedAmount?.() ?? 0) > this.limits.maxBufferedBytes) return; // client trop lent : on jette
    try {
      conn.send(text);
    } catch {
      /* socket fermée */
    }
  }

  private err(conn: Conn, code: string, ref?: string): void {
    this.send(conn, ref ? { t: 'err', code, ref } : { t: 'err', code });
  }

  private strike(conn: Conn, code: string): void {
    const n = (this.strikes.get(conn) ?? 0) + 1;
    this.strikes.set(conn, n);
    if (n > this.limits.maxStrikes) return this.kill(conn, CLOSE.rate, 'rate');
    if (n % 20 === 1) this.err(conn, code);
  }

  private kill(conn: Conn, code: number, reason: string): void {
    try {
      conn.close(code, reason);
    } catch {
      /* déjà fermée */
    }
    void this.closed(conn);
  }
}
