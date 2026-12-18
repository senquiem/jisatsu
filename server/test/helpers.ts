import WebSocket from 'ws';
import { b64, idFromPub } from '../src/core/crypto';
import { authMessage, type ConnKind } from '../src/core/protocol';
import { startServer, type RunningServer, type ServerConfig } from '../src/node/server';

export const SECRET = 'test-ip-hash-secret-0123456789';
export const ADMIN = 'test-admin-token-0123456789abcdef';

export async function boot(over: Partial<ServerConfig> = {}): Promise<RunningServer> {
  return startServer({
    port: 0,
    bindHost: '127.0.0.1',
    adminPort: 0,
    dataDir: ':memory:',
    legalDir: ':memory:',
    ipHashSecret: SECRET,
    adminToken: ADMIN,
    relayHost: 'relay.test',
    trustProxy: false,
    requireTls: false,
    allowedOrigins: [],
    legalPublicKey: null,
    turn: null,
    quiet: true,
    ...over,
  });
}

export interface Key {
  id: string;
  pub: string;
  sign(text: string): Promise<string>;
}

export async function newKey(): Promise<Key> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    id: await idFromPub(raw),
    pub: b64(raw),
    sign: async (text) => b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(text))),
  };
}

export type Msg = Record<string, any>;

/** Petit client de test : file des trames reçues + attente par prédicat. */
export class Client {
  readonly ws: WebSocket;
  readonly inbox: Msg[] = [];
  private waiters: Array<{ pred: (m: Msg) => boolean; ok: (m: Msg) => void }> = [];
  closed: Promise<{ code: number; reason: string }>;
  key!: Key;

  constructor(port: number, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as Msg;
      const i = this.waiters.findIndex((w) => w.pred(m));
      if (i >= 0) this.waiters.splice(i, 1)[0].ok(m);
      else this.inbox.push(m);
    });
    this.closed = new Promise((ok) => this.ws.on('close', (code, reason) => ok({ code, reason: reason.toString() })));
    this.ws.on('error', () => undefined);
  }

  next(pred: (m: Msg) => boolean = () => true, ms = 2000): Promise<Msg> {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    return new Promise((ok, ko) => {
      const w = { pred, ok: (m: Msg) => (clearTimeout(timer), ok(m)) };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        ko(new Error(`timeout waiting for frame; inbox=${JSON.stringify(this.inbox)}`));
      }, ms);
      this.waiters.push(w);
    });
  }

  type(t: string, ms?: number): Promise<Msg> {
    return this.next((m) => m.t === t, ms);
  }

  send(obj: object): void {
    this.ws.send(JSON.stringify(obj));
  }

  async quiet(ms = 150): Promise<Msg[]> {
    await new Promise((r) => setTimeout(r, ms));
    return this.inbox.splice(0);
  }

  close(): void {
    this.ws.close();
  }
}

export async function connect(srv: RunningServer, kind: ConnKind = 'main', key?: Key, headers?: Record<string, string>): Promise<Client> {
  const c = new Client(srv.port, headers);
  c.key = key ?? (await newKey());
  const ch = await c.type('challenge');
  c.send({ t: 'auth', kind, pub: c.key.pub, sig: await c.key.sign(authMessage('relay.test', kind, ch.nonce)) });
  const ready = await c.type('ready');
  if (ready.id !== c.key.id) throw new Error('id mismatch');
  return c;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function adminFetch(srv: RunningServer, path: string, init: RequestInit = {}, token = ADMIN): Promise<{ status: number; body: any }> {
  const r = await fetch(`http://127.0.0.1:${srv.adminPort}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  return { status: r.status, body: await r.json() };
}

/** Enveloppe factice (le relais ne la lit pas). */
export const env = (n = 1) => ({ v: 2, p: JSON.stringify({ n, secret: 'chiffré' }), s: 'sig', k: 'key' });
