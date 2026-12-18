/**
 * Vérification de bout en bout d'un relais déployé :
 *   npm run smoke -- wss://miside-relay.xxx.workers.dev/ws
 * Teste : authentification, mise en relation, routage 1:1, file hors ligne, TURN, signalement.
 * (Laisse un signalement « test » dans la file de modération : résolvez-le ensuite.)
 */
import { b64, idFromPub } from '../src/core/crypto';
import { authMessage, type ConnKind } from '../src/core/protocol';

type Msg = Record<string, any>;
const url = process.argv[2];
if (!url) {
  console.error('Usage : npm run smoke -- wss://votre-relais/ws');
  process.exit(1);
}
const host = new URL(url).host;

async function client(kind: ConnKind, keep?: CryptoKeyPair) {
  const pair = keep ?? ((await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const id = await idFromPub(raw);
  const ws = new WebSocket(url);
  const inbox: Msg[] = [];
  const waiters: Array<[(m: Msg) => boolean, (m: Msg) => void]> = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as Msg;
    const i = waiters.findIndex(([p]) => p(m));
    if (i >= 0) waiters.splice(i, 1)[0][1](m);
    else inbox.push(m);
  };
  const next = (t: string, ms = 5000) =>
    new Promise<Msg>((ok, ko) => {
      const i = inbox.findIndex((m) => m.t === t);
      if (i >= 0) return ok(inbox.splice(i, 1)[0]);
      const timer = setTimeout(() => ko(new Error(`pas de « ${t} » (reçu : ${JSON.stringify(inbox)})`)), ms);
      waiters.push([(m) => m.t === t, (m) => (clearTimeout(timer), ok(m))]);
    });
  const send = (o: object) => ws.send(JSON.stringify(o));
  const ch = await next('challenge');
  const sig = b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(authMessage(host, kind, ch.nonce))));
  send({ t: 'auth', kind, pub: b64(raw), sig });
  const ready = await next('ready');
  if (ready.id !== id) throw new Error('id incohérent');
  return { id, pair, ws, next, send, inbox };
}

const step = (s: string) => console.log(`✔ ${s}`);
try {
  const a = await client('eph');
  const b = await client('eph');
  step('authentification (défi signé)');
  a.send({ t: 'search', mode: 'voice' });
  await new Promise((r) => setTimeout(r, 200));
  b.send({ t: 'search', mode: 'voice' });
  const ma = await a.next('match');
  await b.next('match');
  if (ma.peer !== b.id) throw new Error('mauvais pair');
  step('mise en relation aléatoire');
  a.send({ t: 'send', to: b.id, env: { v: 2, p: 'test', s: '', k: '' }, ref: '1' });
  await b.next('msg');
  step('routage 1:1');
  a.send({ t: 'turn' });
  const turn = await Promise.race([a.next('turn'), a.next('err')]);
  console.log(turn.t === 'turn' ? `✔ TURN : ${JSON.stringify(turn.iceServers[0].urls)}` : `✖ TURN non configuré (${turn.code})`);
  const m1 = await client('main');
  const kB = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  const idB = await idFromPub(new Uint8Array(await crypto.subtle.exportKey('raw', kB.publicKey)));
  m1.send({ t: 'send', to: idB, env: { v: 2, p: 'hors-ligne', s: '', k: '' }, store: true, ref: 'q' });
  const ack = await m1.next('ack');
  if (ack.status !== 'accepted' && ack.status !== 'queued') throw new Error(`file hors ligne : ${ack.status}`);
  const m2 = await client('main', kB);
  const q = await m2.next('msg');
  m2.send({ t: 'got', qids: [q.qid] });
  step('file hors ligne');
  a.send({ t: 'report', reported: b.id, reason: 'other', details: 'test automatique (smoke) — à résoudre', ref: 'r' });
  const rep = await a.next('report-ok');
  step(`signalement (réf. ${rep.id})`);
  for (const c of [a, b, m1, m2]) c.ws.close();
  console.log('Tout fonctionne.');
  process.exit(0);
} catch (e) {
  console.error(`✖ ${(e as Error).message}`);
  process.exit(1);
}
