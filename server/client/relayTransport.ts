/**
 * Transport « relais MiSide » : remplace les brokers MQTT publics par NOTRE relais (miside-server).
 * Même interface que ./transport (createTransport) → aucun autre service à modifier pour basculer.
 *
 * À copier dans  src/services/relayTransport.ts  (voir miside-server/client/INTEGRATION.md).
 * Activation :   VITE_RELAY_URL=wss://relais.exemple.fr/ws   (ou wss://miside-relay.xxx.workers.dev/ws)
 *
 * Ce qui change par rapport au bus public :
 *  - Une WebSocket TLS par identité, authentifiée par défi signé (clé de l'appareil / clé éphémère).
 *    Les identités ne sont pas liées entre elles côté serveur (connexions distinctes).
 *  - Messages avec `to` : routés 1:1 par le relais, toujours SIGNÉS de bout en bout (envelope.ts) et
 *    revérifiés ici ; le relais ne peut ni forger ni modifier, et l'id expéditeur qu'il annonce doit
 *    correspondre à la signature.
 *  - Messages SANS `to` (présences) : plus jamais diffusés.
 *      · présence éphémère « searching » → file de mise en relation côté serveur ; quand le relais
 *        attribue un pair, on simule ici sa présence pour le Lobby (qui invite comme avant) ;
 *      · présence long terme → jetons aveugles d'amis (HMAC d'un secret ECDH partagé entre deux amis,
 *        renouvelés chaque jour), envoyés sur une 3e connexion à clé jetable. Le relais apprend
 *        seulement que deux connexions anonymes partagent un jeton ; le Lobby reçoit une présence
 *        simulée pour chaque ami en ligne.
 *  - DM vers un ami hors ligne : déposés dans la file chiffrée du relais (30 j), livrés à sa reconnexion.
 *  - Identifiants TURN éphémères : relayIceServers() ; signalements : submitRelayReport().
 */
import { MAX_WIRE_BYTES, b64, generateIdentity, peekEnvelope, sealEnvelope, signString, unb64, verifyEnvelope, type SigningIdentity, type WireEnvelope } from './envelope';
import type { Envelope, Transport } from './transport';

type Kind = 'main' | 'eph' | 'presence';
type Frame = Record<string, unknown> & { t?: string };

/** Types mis en file hors ligne s'ils ne peuvent pas être livrés tout de suite. */
const STORE_TYPES = new Set(['dm', 'dm-hello', 'dm-key', 'pkx']);
const PKX = 'pkx';
const FRIEND_PRESENCE_EVERY = 4000;
const PRESENCE_REFRESH_MS = 5 * 60_000;
const PKX_RETRY_MS = 10 * 60_000;
const MAX_QUEUED_AGE_MS = 31 * 24 * 3600_000;
const PER_SENDER_PER_SEC = 30;
const MAX_PENDING_VERIFY = 256;
const LINGER_MS = 5 * 60_000;

const env = ((import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}) as Record<string, string | undefined>;
const timers = globalThis;
const authMessage = (host: string, kind: Kind, nonce: string) => `miside-relay-auth-v1\n${host.toLowerCase()}\n${kind}\n${nonce}`;
const clip = (v: unknown, n: number): string => (typeof v === 'string' ? v.slice(0, n) : '');
/** Personnages reçus du relais : forme vérifiée, longueurs bornées, adultes uniquement. */
function readPersonas(v: unknown): BotPersona[] {
  if (!Array.isArray(v)) return [];
  return v
    .slice(0, 12)
    .map((p: Record<string, unknown>) => ({
      id: clip(p?.id, 24),
      pseudo: clip(p?.pseudo, 24),
      gender: p?.gender === 'm' ? ('m' as const) : ('f' as const),
      age: Number(p?.age),
      city: clip(p?.city, 40),
      bio: clip(p?.bio, 90),
      seed: Number(p?.seed) >>> 0,
    }))
    .filter((p) => /^[a-z0-9_-]{1,24}$/.test(p.id) && p.pseudo && p.age >= 18 && p.age < 40);
}
const hex = (u: Uint8Array) => [...u].map((x) => x.toString(16).padStart(2, '0')).join('');

export interface RelayTransportOptions {
  /** wss://…/ws — défaut : VITE_RELAY_URL. */
  url?: string;
  /** Liste des ids d'amis (pour la présence). Défaut : localStorage `onde.friends.<id principal>`. */
  friendIds?: () => string[];
  /**
   * Stockage des clés de présence des amis (révèle la liste d'amis : à chiffrer au repos si possible,
   * ex. le coffre de l'app). Défaut : localStorage.
   */
  storage?: { get(key: string): string | null; set(key: string, value: string): void };
}

export interface RelayReport {
  /** Id signalé (éphémère pour un inconnu, long terme pour un ami). */
  target: string;
  /** Une des raisons du serveur, ou texte libre (envoyé comme « other » + détails). */
  reason: string;
  details?: string;
  /** Ce que le signalant choisit de joindre (ex. derniers messages vus en clair). */
  evidence?: Array<{ from: 'me' | 'them'; text: string; at?: number }>;
}

/** Données publiques d'un personnage IA (envoyées par le relais dans la trame `alone`). */
export interface BotPersona {
  id: string;
  pseudo: string;
  gender: 'f' | 'm';
  age: number;
  city: string;
  bio: string;
  seed: number;
}

/** `alone` : personne d'autre ne cherche ; bots = personnages IA disponibles. */
export interface AloneInfo {
  bots: boolean;
  personas: BotPersona[];
}

export type BotAnswer = { parts: string[]; end: boolean } | { error: string };

export type RelayTransport = Transport & {
  iceServers(): Promise<RTCIceServer[] | null>;
  report(r: RelayReport): Promise<boolean>;
  /** Demande au relais de ne plus jamais nous apparier avec ce pair (id éphémère). */
  avoid(target: string): boolean;
  /** true = connexion principale au relais ouverte. */
  linkUp(): boolean;
  subscribeLink(l: () => void): () => void;
  subscribeAlone(l: (info: AloneInfo) => void): () => void;
  /** Message à un personnage IA, sur une connexion éphémère dédiée (clé jetable). null = pas de réponse. */
  askBot(persona: string, history: Array<{ r: 'u' | 'b'; c: string }>): Promise<BotAnswer | null>;
  /** Fin de la discussion avec l'IA : la connexion dédiée est fermée. */
  endBot(): void;
};

export const relayUrl = (): string | null => {
  const u = env.VITE_RELAY_URL;
  return u?.startsWith('wss://') ? u : u && /^ws:\/\/(localhost|127\.0\.0\.1)/.test(u) ? u : null;
};
export const relayConfigured = (): boolean => relayUrl() !== null;

/* ── Une connexion authentifiée ───────────────────────────────────────────── */

class Link {
  private ws: WebSocket | null = null;
  private outbox: string[] = [];
  private backoff = 1000;
  private pinger: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  ready = false;
  identity: SigningIdentity | null = null;
  lastMatchAt = 0;
  peers = new Set<string>();

  private readonly url: string;
  readonly kind: Kind;
  private readonly getIdentity: () => Promise<SigningIdentity>;
  private readonly onFrame: (link: Link, m: Frame) => void;
  private readonly onReady: (link: Link) => void;
  private readonly onDown: (link: Link) => void;

  constructor(
    url: string,
    kind: Kind,
    getIdentity: () => Promise<SigningIdentity>,
    onFrame: (link: Link, m: Frame) => void,
    onReady: (link: Link) => void,
    onDown: (link: Link) => void = () => undefined,
  ) {
    this.url = url;
    this.kind = kind;
    this.getIdentity = getIdentity;
    this.onFrame = onFrame;
    this.onReady = onReady;
    this.onDown = onDown;
    void this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.identity = await this.getIdentity();
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      timers.setTimeout(() => void this.connect(), 30_000);
      return;
    }
    this.ws = ws;
    const host = new URL(this.url).host;
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string' || e.data.length > MAX_WIRE_BYTES + 32_768) return;
      let m: Frame;
      try {
        m = JSON.parse(e.data) as Frame;
      } catch {
        return;
      }
      if (m.t === 'challenge' && typeof m.nonce === 'string' && this.identity) {
        const id = this.identity;
        void signString(id, authMessage(host, this.kind, m.nonce)).then((sig) => ws.send(JSON.stringify({ t: 'auth', kind: this.kind, pub: id.pub, sig })));
        return;
      }
      if (m.t === 'ready') {
        if (m.id !== this.identity?.id) return ws.close();
        this.ready = true;
        this.backoff = 1000;
        const pending = this.outbox.splice(0);
        pending.forEach((t) => ws.send(t));
        this.pinger = timers.setInterval(() => ws.readyState === 1 && ws.send('{"t":"ping"}'), 25_000);
        this.onReady(this);
        return;
      }
      this.onFrame(this, m);
    };
    let handled = false;
    const down = (code: number) => {
      if (handled || this.ws !== ws) return;
      handled = true;
      const was = this.ready;
      this.ready = false;
      if (this.pinger) timers.clearInterval(this.pinger);
      if (this.stopped) return;
      if (was) this.onDown(this);
      // Banni (4003) : on ne martèle pas le relais.
      const wait = code === 4003 || code === 4030 ? 10 * 60_000 : this.backoff * (0.75 + Math.random() / 2);
      this.backoff = Math.min(this.backoff * 2, 30_000);
      timers.setTimeout(() => void this.connect(), wait);
    };
    ws.onclose = (e) => down(e.code);
    // Certains échecs (connexion refusée par la CSP, réseau coupé) ne déclenchent qu'« error » : on réessaie quand même.
    ws.onerror = () => timers.setTimeout(() => ws.readyState === 3 && down(1006), 1000);
  }

  send(obj: object): void {
    const text = JSON.stringify(obj);
    if (this.ready && this.ws?.readyState === 1) this.ws.send(text);
    else if (this.outbox.length < 200) this.outbox.push(text);
  }

  close(): void {
    this.stopped = true;
    this.ready = false;
    if (this.pinger) timers.clearInterval(this.pinger);
    try {
      this.ws?.close(1000);
    } catch {
      /* déjà fermée */
    }
  }
}

/* ── Clé ECDH de présence (non extractible, IndexedDB si disponible) ──────── */

async function loadPresenceKey(owner: string): Promise<CryptoKeyPair> {
  const make = () => crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']) as Promise<CryptoKeyPair>;
  if (typeof indexedDB === 'undefined') return make();
  try {
    const db = await new Promise<IDBDatabase>((ok, ko) => {
      const r = indexedDB.open('miside-relay', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('keys');
      r.onsuccess = () => ok(r.result);
      r.onerror = () => ko(r.error);
    });
    const get = await new Promise<CryptoKeyPair | undefined>((ok) => {
      const q = db.transaction('keys').objectStore('keys').get(`presence:${owner}`);
      q.onsuccess = () => ok(q.result as CryptoKeyPair | undefined);
      q.onerror = () => ok(undefined);
    });
    if (get?.privateKey && get.publicKey) return get;
    const pair = await make();
    await new Promise<void>((ok) => {
      const tx = db.transaction('keys', 'readwrite');
      tx.objectStore('keys').put(pair, `presence:${owner}`);
      tx.oncomplete = () => ok();
      tx.onerror = () => ok();
    });
    return pair;
  } catch {
    return make();
  }
}

function lsGet(key: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}
function lsSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    /* stockage indisponible */
  }
}

/* ── Le transport ─────────────────────────────────────────────────────────── */

let active: RelayTransport | null = null;

export function createRelayTransport(opts: RelayTransportOptions = {}): RelayTransport {
  const url = opts.url ?? relayUrl();
  if (!url) throw new Error('VITE_RELAY_URL manquant (wss://…/ws)');

  const listeners = new Set<(m: Envelope) => void>();
  const links = new Map<string, { identity: SigningIdentity; link: Link }>();
  let mainId: string | null = null;
  let presenceLink: Link | null = null;
  /** Connexions éphémères retirées après une rencontre : gardées ~5 min pour avoid / report. */
  const lingering = new Map<string, { link: Link; timer: ReturnType<typeof setTimeout> }>();
  /** Présence masquée (compte déconnecté) : aucun jeton envoyé, personne ne nous voit en ligne. */
  let hidden = false;
  let mainUp = false;
  const linkListeners = new Set<() => void>();
  const setMainUp = (up: boolean) => {
    if (up === mainUp) return;
    mainUp = up;
    linkListeners.forEach((l) => l());
  };
  const intervals: Array<ReturnType<typeof setInterval>> = [];

  const emit = (m: Envelope) =>
    listeners.forEach((l) => {
      try {
        l(m);
      } catch {
        /* un service qui plante n'arrête pas les autres */
      }
    });

  /* Anti-rejeu + anti-flood (comme transport.ts). */
  const seen = new Map<string, number>();
  const remember = (n: string) => {
    seen.set(n, Date.now());
    if (seen.size > 5000) for (const [k, t] of seen) if (t < Date.now() - MAX_QUEUED_AGE_MS || seen.size > 4000) seen.delete(k);
  };
  let windowStart = 0;
  const perSender = new Map<string, number>();
  const allow = (from: string) => {
    const now = Date.now();
    if (now - windowStart > 1000) {
      windowStart = now;
      perSender.clear();
    }
    const c = (perSender.get(from) ?? 0) + 1;
    perSender.set(from, c);
    return c <= PER_SENDER_PER_SEC;
  };

  const aloneListeners = new Set<(info: AloneInfo) => void>();
  /** Connexion éphémère dédiée aux personnages IA (clé jetable, fermée à la fin de la discussion). */
  let botLink: Link | null = null;

  /* Requêtes avec réponse (TURN, signalement, IA). */
  let refSeq = 0;
  const pending = new Map<string, (m: Frame | null) => void>();
  /** Le relais ne renvoie pas `ref` dans ses réponses TURN : on les sert dans l'ordre des demandes. */
  const pendingTurn: string[] = [];
  const request = (link: Link, obj: Frame, ms = 8000) =>
    new Promise<Frame | null>((ok) => {
      const ref = `c${++refSeq}`;
      if (obj.t === 'turn') pendingTurn.push(ref);
      const timer = timers.setTimeout(() => {
        pending.delete(ref);
        ok(null);
      }, ms);
      pending.set(ref, (m) => {
        timers.clearTimeout(timer);
        ok(m);
      });
      link.send({ ...obj, ref });
    });

  /* ── réception ── */

  let verifyChain: Promise<void> = Promise.resolve();
  let inFlight = 0;
  let gotBatch: number[] = [];
  let gotTimer: ReturnType<typeof setTimeout> | null = null;
  const ackQueued = (link: Link, qid: number) => {
    gotBatch.push(qid);
    if (gotTimer) return;
    gotTimer = timers.setTimeout(() => {
      link.send({ t: 'got', qids: gotBatch.splice(0) });
      gotTimer = null;
    }, 300);
  };

  const onMsg = (link: Link, m: Frame) => {
    const wire = m.env as WireEnvelope | undefined;
    const queued = m.queued === true && typeof m.qid === 'number';
    if (queued) ackQueued(link, m.qid as number);
    if (!wire || typeof wire !== 'object' || typeof wire.p !== 'string' || !link.identity) return;
    // Message hors ligne : sa fraîcheur se juge à la date du dépôt (≤ 31 j), le nonce empêche le rejeu.
    let at = Date.now();
    if (queued) {
      try {
        at = Number((JSON.parse(wire.p) as { ts?: unknown }).ts);
      } catch {
        return;
      }
      if (!Number.isFinite(at) || Date.now() - at > MAX_QUEUED_AGE_MS || at - Date.now() > 60_000) return;
    }
    const peeked = peekEnvelope(wire, at);
    if (!peeked) return;
    const { payload } = peeked;
    // Seuls les types prévus pour la file hors ligne peuvent arriver « en différé » (anti-rejeu par un relais compromis).
    if (queued && !STORE_TYPES.has(payload.type)) return;
    // Le relais annonce l'expéditeur authentifié ; il doit coïncider avec la signature.
    if (payload.from !== m.from || payload.to !== link.identity.id) return;
    if (seen.has(payload.n) || inFlight >= MAX_PENDING_VERIFY || !allow(payload.from)) return;
    inFlight++;
    remember(payload.n);
    verifyChain = verifyChain
      .then(async () => {
        if (!(await verifyEnvelope(peeked.wire, payload))) return;
        if (payload.type === PKX) return onPkx(payload.from, payload.data);
        emit({ from: payload.from, to: payload.to, type: payload.type, data: payload.data });
      })
      .catch(() => undefined)
      .finally(() => {
        inFlight--;
      });
  };

  const onFrame = (link: Link, m: Frame) => {
    let ref = typeof m.ref === 'string' && pending.has(m.ref) ? m.ref : undefined;
    if (!ref && (m.t === 'turn' || (m.t === 'err' && m.code === 'turn-unavailable'))) {
      while (pendingTurn.length && !pending.has(pendingTurn[0])) pendingTurn.shift();
      ref = pendingTurn.shift();
    }
    if (ref && (m.t === 'turn' || m.t === 'report-ok' || m.t === 'bot-reply' || m.t === 'err')) {
      pending.get(ref)?.(m);
      pending.delete(ref);
      return;
    }
    switch (m.t) {
      case 'msg':
        return onMsg(link, m);
      case 'match': {
        if (link.kind !== 'eph' || typeof m.peer !== 'string') return;
        const peer = m.peer;
        link.peers.add(peer);
        link.lastMatchAt = Date.now();
        // Le relais nous attribue un pair : on le présente au Lobby comme une présence « searching ».
        const fake: Envelope = { from: peer, type: 'presence', data: { eph: true, mode: m.mode === 'text' ? 'text' : 'voice', state: 'searching' } };
        emit(fake);
        timers.setTimeout(() => links.has(link.identity?.id ?? '') && emit(fake), 1500);
        return;
      }
      case 'alone': {
        if (link.kind !== 'eph' || link === botLink) return;
        const info: AloneInfo = { bots: m.bots === true, personas: readPersonas(m.personas) };
        aloneListeners.forEach((l) => {
          try {
            l(info);
          } catch {
            /* ignoré */
          }
        });
        return;
      }
      case 'presence': {
        if (typeof m.token !== 'string') return;
        const friend = tokenOwner.get(m.token);
        if (!friend) return;
        if (m.online === true) {
          if (hidden) return;
          const was = onlineFriends.has(friend);
          onlineFriends.add(friend);
          if (!was) emit({ from: friend, type: 'presence', data: {} });
        } else {
          // Hors ligne seulement si aucun autre jeton de cet ami n'est encore « en ligne ».
          onlineTokens.delete(m.token);
          if (![...onlineTokens].some((t) => tokenOwner.get(t) === friend)) dropFriend(friend);
          return;
        }
        onlineTokens.add(m.token);
        return;
      }
    }
  };

  /* ── présence des amis : jetons aveugles ── */

  const tokenOwner = new Map<string, string>();
  const onlineTokens = new Set<string>();
  const onlineFriends = new Set<string>();
  /** Ami plus en ligne : le Lobby le retire tout de suite (sans attendre 11 s sans présence). */
  const dropFriend = (friend: string) => {
    if (onlineFriends.delete(friend)) emit({ from: friend, type: 'presence', data: { offline: true } });
  };
  const dropAllFriends = () => {
    onlineTokens.clear();
    [...onlineFriends].forEach(dropFriend);
  };
  let presenceKey: Promise<CryptoKeyPair> | null = null;
  let myPresencePub: string | null = null;
  const sharedKeys = new Map<string, Promise<CryptoKey>>();
  const pkxSent = new Map<string, number>();
  const pkxReplied = new Map<string, number>();
  let lastTokens = '';
  let lastTokensAt = 0;

  const friendKeysKey = () => `miside.relay.pk.${mainId}`;
  const store = opts.storage ?? { get: lsGet, set: lsSet };
  const friendKeys = (): Record<string, string> => {
    try {
      return JSON.parse(store.get(friendKeysKey()) ?? '{}') as Record<string, string>;
    } catch {
      return {};
    }
  };
  let memoryKeys: Record<string, string> = {};
  const getKeys = () => ({ ...memoryKeys, ...friendKeys() });
  const setKey = (id: string, pub: string) => {
    memoryKeys = { ...getKeys(), [id]: pub };
    store.set(friendKeysKey(), JSON.stringify(memoryKeys));
    sharedKeys.delete(id);
  };

  const listFriends = (): string[] => {
    if (opts.friendIds) return opts.friendIds();
    try {
      const list = JSON.parse(lsGet(`onde.friends.${mainId}`) ?? '[]') as Array<{ id?: unknown }>;
      return Array.isArray(list) ? list.map((f) => f.id).filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };

  const sharedHmac = (friend: string, pub: string): Promise<CryptoKey> => {
    let k = sharedKeys.get(friend);
    if (!k) {
      k = (async () => {
        const pair = await (presenceKey as Promise<CryptoKeyPair>);
        const theirs = await crypto.subtle.importKey('raw', unb64(pub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
        const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, pair.privateKey, 256);
        return crypto.subtle.importKey('raw', bits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      })();
      sharedKeys.set(friend, k);
    }
    return k;
  };

  const sendPkx = (friend: string, reply: boolean) => {
    if (!mainId || !myPresencePub) return;
    (reply ? pkxReplied : pkxSent).set(friend, Date.now());
    transport.send({ from: mainId, to: friend, type: PKX, data: { k: myPresencePub, r: reply ? 0 : 1 } });
  };

  const onPkx = (from: string, data: unknown) => {
    const d = (data ?? {}) as { k?: unknown; r?: unknown };
    if (typeof d.k !== 'string' || d.k.length > 120 || !listFriends().includes(from)) return; // non-ami : silence
    try {
      const raw = unb64(d.k);
      if (raw.length !== 65 || raw[0] !== 4) return;
    } catch {
      return;
    }
    if (getKeys()[from] !== d.k) setKey(from, d.k);
    // Toujours répondre à une demande (r=1), au plus une fois toutes les 5 s : si notre propre demande
    // est partie juste avant que l'autre nous ajoute, elle a été ignorée et il attend cette réponse.
    if (d.r === 1 && Date.now() - (pkxReplied.get(from) ?? 0) > 5000) sendPkx(from, true);
    void refreshPresence(true);
  };

  const refreshPresence = async (force = false): Promise<void> => {
    if (!mainId || !presenceKey || !presenceLink) return;
    const friends = listFriends();
    const keys = getKeys();
    const now = Date.now();
    for (const f of friends) if (!keys[f] && now - (pkxSent.get(f) ?? 0) > PKX_RETRY_MS) sendPkx(f, false);
    const day = Math.floor(now / 86_400_000);
    const next = new Map<string, string>();
    for (const f of friends) {
      if (!keys[f]) continue;
      const k = await sharedHmac(f, keys[f]).catch(() => null);
      if (!k) continue;
      for (const d of [day - 1, day]) {
        const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`miside-presence-v1|${d}`)));
        next.set(hex(mac.slice(0, 16)), f);
      }
    }
    const list = hidden ? [] : [...next.keys()].sort();
    const sig = (hidden ? 'hidden:' : '') + list.join(',');
    if (!force && sig === lastTokens && now - lastTokensAt < PRESENCE_REFRESH_MS) return;
    lastTokens = sig;
    lastTokensAt = now;
    tokenOwner.clear();
    next.forEach((f, t) => tokenOwner.set(t, f));
    for (const f of onlineFriends) if (!friends.includes(f)) dropFriend(f);
    if (hidden) dropAllFriends();
    presenceLink.send({ t: 'presence', tokens: list });
  };

  const startMain = (identity: SigningIdentity) => {
    mainId = identity.id;
    presenceKey = loadPresenceKey(identity.id);
    void presenceKey.then(async (p) => {
      myPresencePub = b64(await crypto.subtle.exportKey('raw', p.publicKey));
    });
    // Connexion de présence : clé jetable renouvelée à chaque connexion, jamais liée à l'id principal.
    presenceLink = new Link(
      url,
      'presence',
      async () => (await generateIdentity(false)).identity,
      onFrame,
      () => {
        // Nouvelle connexion : le relais a oublié nos jetons, l'état « en ligne » repart de zéro
        // (sinon un ami parti pendant la coupure resterait affiché en ligne indéfiniment).
        dropAllFriends();
        void refreshPresence(true);
      },
      // Connexion perdue : on ne sait plus qui est en ligne → tout le monde hors ligne tout de suite.
      () => dropAllFriends(),
    );
    intervals.push(
      timers.setInterval(() => {
        // Le Lobby oublie un ami après 11 s sans présence : on lui rappelle ceux qui sont en ligne
        // (seulement si la connexion de présence est ouverte : sinon on n'en sait rien).
        if (!presenceLink?.ready || hidden) return;
        onlineFriends.forEach((f) => emit({ from: f, type: 'presence', data: {} }));
      }, FRIEND_PRESENCE_EVERY),
      timers.setInterval(() => void refreshPresence(), 60_000),
    );
  };

  /* ── envoi ── */

  let sendChain: Promise<void> = Promise.resolve();

  const transport: RelayTransport = {
    kind: 'hybrid',
    send: (m) => {
      const entry = links.get(m.from);
      if (!entry) return; // on ne parle qu'en son propre nom
      const { identity, link } = entry;
      if (!m.to) {
        if (m.type !== 'presence') return; // plus aucune diffusion
        const data = (m.data ?? {}) as { eph?: unknown; mode?: unknown; state?: unknown };
        if (link.kind === 'eph' && data.eph === true) {
          if (data.state === 'searching') {
            if (Date.now() - link.lastMatchAt > 6000) link.send({ t: 'search', mode: data.mode === 'text' ? 'text' : 'voice' });
          } else link.send({ t: 'unsearch' });
        } else if (link.kind === 'main') void refreshPresence();
        return;
      }
      const store = link.kind === 'main' && STORE_TYPES.has(m.type);
      sendChain = sendChain
        .then(async () => {
          const wire = await sealEnvelope(identity, m);
          if (wire.p.length > MAX_WIRE_BYTES) return;
          remember(JSON.parse(wire.p).n as string);
          link.send({ t: 'send', to: m.to, env: wire, store });
        })
        .catch(() => undefined);
    },
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    addIdentity: (identity) => {
      if (links.has(identity.id)) return;
      // La première identité est l'identité long terme de l'appareil ; les suivantes, les éphémères de recherche.
      const kind: Kind = mainId === null ? 'main' : 'eph';
      const link =
        kind === 'main'
          ? new Link(url, kind, async () => identity, onFrame, () => setMainUp(true), () => setMainUp(false))
          : new Link(url, kind, async () => identity, onFrame, () => undefined);
      links.set(identity.id, { identity, link });
      if (kind === 'main') startMain(identity);
    },
    removeIdentity: (id) => {
      const entry = links.get(id);
      if (!entry || id === mainId) return;
      links.delete(id);
      if (entry.link.peers.size === 0) return entry.link.close();
      // Rencontre récente : la connexion reste ouverte ~5 min (signalement / avoid), sans rien recevoir pour l'app.
      const timer = timers.setTimeout(() => {
        lingering.delete(id);
        entry.link.close();
      }, LINGER_MS);
      lingering.set(id, { link: entry.link, timer });
    },
    close: () => {
      links.forEach(({ link }) => link.close());
      links.clear();
      lingering.forEach(({ link, timer }) => {
        timers.clearTimeout(timer);
        link.close();
      });
      lingering.clear();
      presenceLink?.close();
      botLink?.close();
      botLink = null;
      intervals.forEach((i) => timers.clearInterval(i));
      if (active === transport) active = null;
    },

    setHidden: (h) => {
      if (h === hidden) return;
      hidden = h;
      if (h) dropAllFriends();
      void refreshPresence(true);
    },

    // avoidPeer: doit rester identique à miside-server/client/relayTransport.ts
    avoid: (target) => {
      const all = [...links.values(), ...lingering.values()].map((e) => e.link);
      const link = all.find((l) => l.kind === 'eph' && l.peers.has(target));
      if (!link) return false;
      link.send({ t: 'avoid', target });
      return true;
    },

    subscribeAlone: (l) => {
      aloneListeners.add(l);
      return () => aloneListeners.delete(l);
    },

    askBot: async (persona, history) => {
      botLink ??= new Link(url, 'eph', async () => (await generateIdentity(false)).identity, onFrame, () => undefined);
      const r = await request(botLink, { t: 'bot', persona, history }, 20_000);
      if (!r) return null;
      if (r.t === 'err') return { error: typeof r.code === 'string' ? r.code : 'error' };
      const parts = Array.isArray(r.parts) ? r.parts.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 3).map((x) => x.slice(0, 400)) : [];
      return { parts, end: r.end === true };
    },

    endBot: () => {
      botLink?.close();
      botLink = null;
    },

    linkUp: () => mainUp,
    subscribeLink: (l) => {
      linkListeners.add(l);
      return () => linkListeners.delete(l);
    },

    /** Identifiants TURN éphémères (demandés de préférence via une connexion éphémère). */
    iceServers: async () => {
      if (iceCache && iceCache.until > Date.now()) return iceCache.servers;
      const all = [...links.values()].map((e) => e.link).filter((l) => l.ready);
      const link = all.find((l) => l.kind === 'eph') ?? all[0];
      if (!link) return null;
      const r = await request(link, { t: 'turn' });
      if (!r || r.t !== 'turn' || !Array.isArray(r.iceServers)) return null;
      const servers = r.iceServers as RTCIceServer[];
      iceCache = { servers, until: Date.now() + Math.max(30, Number(r.ttl) - 60) * 1000 };
      return servers;
    },

    report: async (rep) => {
      const REASONS = ['spam', 'harassment', 'sexual', 'minor', 'violence', 'hate', 'illegal', 'impersonation', 'other'];
      const all = [...links.values(), ...lingering.values()].map((e) => e.link);
      // Un inconnu se signale depuis la connexion éphémère qui l'a rencontré (le relais le sait apparié).
      const link = all.find((l) => l.kind === 'eph' && l.peers.has(rep.target)) ?? all.find((l) => l.kind === 'main');
      if (!link) return false;
      const known = REASONS.includes(rep.reason);
      const details = [known ? '' : rep.reason, rep.details ?? ''].filter(Boolean).join(' — ').slice(0, 1000) || undefined;
      const r = await request(link, {
        t: 'report',
        reported: rep.target,
        reason: known ? rep.reason : 'other',
        details,
        evidence: rep.evidence?.slice(-50).map((e) => ({ from: e.from, text: String(e.text).slice(0, 2000), at: e.at })),
      });
      return !!r && r.t === 'report-ok';
    },
  };
  let iceCache: { servers: RTCIceServer[]; until: number } | null = null;
  active = transport;
  return transport;
}

/** Transport relais actif (ou null si l'app tourne encore sur l'ancien bus). */
export const getRelayTransport = (): RelayTransport | null => active;

/** Serveurs TURN éphémères pour RTCPeerConnection (null si pas de relais / pas de TURN). */
export const relayIceServers = (): Promise<RTCIceServer[] | null> => active?.iceServers() ?? Promise.resolve(null);

// avoidPeer: doit rester identique à miside-server/client/relayTransport.ts
/** Ne plus être apparié avec ce pair (id éphémère) : envoyé depuis la connexion éphémère qui l'a rencontré. */
export const avoidPeer = (target: string): boolean => active?.avoid(target) ?? false;

/** Connexion principale au relais : true = ouverte (ou pas de relais du tout). */
export const relayLinkUp = (): boolean => (active ? active.linkUp() : true);
export const subscribeRelayLink = (l: () => void): (() => void) => active?.subscribeLink(l) ?? (() => undefined);

/** Envoie un signalement au relais de modération. */
export const submitRelayReport = (r: RelayReport): Promise<boolean> => active?.report(r) ?? Promise.resolve(false);

/** Trames `alone` du relais (personne d'autre ne cherche). */
export const subscribeAlone = (l: (info: AloneInfo) => void): (() => void) => active?.subscribeAlone(l) ?? (() => undefined);
export const askBot = (persona: string, history: Array<{ r: 'u' | 'b'; c: string }>): Promise<BotAnswer | null> => active?.askBot(persona, history) ?? Promise.resolve(null);
export const endBot = (): void => active?.endBot();
