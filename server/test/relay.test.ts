import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { authMessage } from '../src/core/protocol';
import type { RunningServer } from '../src/node/server';
import { boot, Client, connect, env, newKey, sleep } from './helpers';

describe('authentification (défi / réponse)', () => {
  let srv: RunningServer;
  before(async () => (srv = await boot({ limits: { authTimeoutMs: 300 } })));
  after(() => srv.close());

  test('signature valide → ready avec id = empreinte de la clé', async () => {
    const c = await connect(srv);
    assert.match(c.key.id, /^[0-9a-f]{40}$/);
    c.close();
  });

  test('signature invalide → fermeture 4001', async () => {
    const c = new Client(srv.port);
    const k = await newKey();
    const other = await newKey();
    const ch = await c.type('challenge');
    c.send({ t: 'auth', kind: 'main', pub: k.pub, sig: await other.sign(authMessage('relay.test', 'main', ch.nonce)) });
    assert.equal((await c.closed).code, 4001);
  });

  test('défi signé pour un autre domaine / un autre type / un autre nonce → refus', async () => {
    for (const make of [
      (n: string) => authMessage('evil.example', 'main', n),
      (n: string) => authMessage('relay.test', 'eph', n),
      () => authMessage('relay.test', 'main', 'a'.repeat(64)),
    ]) {
      const c = new Client(srv.port);
      const k = await newKey();
      const ch = await c.type('challenge');
      c.send({ t: 'auth', kind: 'main', pub: k.pub, sig: await k.sign(make(ch.nonce)) });
      assert.equal((await c.closed).code, 4001);
    }
  });

  test('rien avant auth : toute autre trame → fermeture', async () => {
    const c = new Client(srv.port);
    await c.type('challenge');
    c.send({ t: 'send', to: 'a'.repeat(40), env: env() });
    assert.equal((await c.closed).code, 4001);
  });

  test('pas d’auth dans le délai → fermeture 4002', async () => {
    const c = new Client(srv.port);
    await c.type('challenge');
    const res = await Promise.race([c.closed, sleep(2000).then(() => null)]);
    assert.ok(res && res.code === 4002, `attendu 4002, reçu ${JSON.stringify(res)}`);
  });

  test('un même id ne peut pas être à la fois éphémère et principal', async () => {
    const k = await newKey();
    const a = await connect(srv, 'main', k);
    const b = new Client(srv.port);
    const ch = await b.type('challenge');
    b.send({ t: 'auth', kind: 'eph', pub: k.pub, sig: await k.sign(authMessage('relay.test', 'eph', ch.nonce)) });
    assert.equal((await b.closed).code, 4001);
    a.close();
  });
});

describe('routage 1:1', () => {
  let srv: RunningServer;
  before(async () => (srv = await boot()));
  after(() => srv.close());

  test('principal → principal : livré au seul destinataire, avec from authentifié', async () => {
    const a = await connect(srv);
    const b = await connect(srv);
    const c = await connect(srv);
    a.send({ t: 'send', to: b.key.id, env: env(7), ref: 'r1' });
    assert.deepEqual(await a.type('ack'), { t: 'ack', ref: 'r1', status: 'accepted' });
    const m = await b.type('msg');
    assert.equal(m.from, a.key.id);
    assert.deepEqual(m.env, env(7));
    assert.deepEqual(await c.quiet(), [], 'aucune diffusion vers les autres');
    [a, b, c].forEach((x) => x.close());
  });

  test('destinataire hors ligne sans store → accepted (aucun oracle de présence)', async () => {
    const a = await connect(srv);
    a.send({ t: 'send', to: 'f'.repeat(40), env: env(), ref: 'x' });
    assert.equal((await a.type('ack')).status, 'accepted');
    a.close();
  });

  test('enveloppe trop grosse / destinataire invalide → refus', async () => {
    const a = await connect(srv);
    a.send({ t: 'send', to: 'nope', env: env(), ref: 'a' });
    assert.equal((await a.type('err')).code, 'bad-recipient');
    a.send({ t: 'send', to: 'f'.repeat(40), env: { big: 'x'.repeat(85 * 1024) }, ref: 'b' });
    assert.equal((await a.type('err')).code, 'too-large');
    a.close();
  });

  test('trame > maxFrameBytes → fermeture 4009', async () => {
    const a = await connect(srv);
    a.send({ t: 'send', to: 'f'.repeat(40), env: { big: 'x'.repeat(200 * 1024) } });
    const { code } = await a.closed;
    assert.ok(code === 4009 || code === 1009, `code ${code}`);
  });

  test('éphémère non apparié : ne peut écrire à personne, et personne ne peut lui écrire', async () => {
    const e = await connect(srv, 'eph');
    const m = await connect(srv, 'main');
    e.send({ t: 'send', to: m.key.id, env: env(), ref: '1' });
    assert.equal((await e.type('err')).code, 'forbidden');
    // Vers un éphémère en ligne non apparié : jeté en silence, même accusé que s'il était hors ligne.
    m.send({ t: 'send', to: e.key.id, env: env(), ref: '2' });
    assert.deepEqual(await m.type('ack'), { t: 'ack', ref: '2', status: 'accepted' });
    assert.deepEqual(await e.quiet(), []);
    e.close();
    m.close();
  });
});

describe('mise en relation aléatoire (file serveur)', () => {
  let srv: RunningServer;
  before(async () => (srv = await boot()));
  after(() => srv.close());

  test('deux éphémères du même mode sont appariés, puis peuvent (seulement entre eux) se parler', async () => {
    const a = await connect(srv, 'eph');
    const b = await connect(srv, 'eph');
    const t = await connect(srv, 'eph');
    t.send({ t: 'search', mode: 'text' });
    a.send({ t: 'search', mode: 'voice' });
    await sleep(30);
    b.send({ t: 'search', mode: 'voice' });
    const ma = await a.type('match');
    const mb = await b.type('match');
    assert.equal(ma.peer, b.key.id);
    assert.equal(mb.peer, a.key.id);
    assert.equal(ma.mode, 'voice');
    a.send({ t: 'send', to: b.key.id, env: env(1), ref: 'i' });
    assert.equal((await a.type('ack')).status, 'accepted');
    assert.equal((await b.type('msg')).from, a.key.id);
    // le troisième (mode texte) n'a rien vu et ne peut pas leur écrire
    assert.deepEqual((await t.quiet()).filter((m) => m.t !== 'alone'), []);
    t.send({ t: 'send', to: a.key.id, env: env(), ref: 'z' });
    assert.equal((await t.type('err')).code, 'forbidden');
    [a, b, t].forEach((x) => x.close());
  });

  test('textOnly forme une file séparée ; un pair déjà rencontré n’est pas ré-apparié', async () => {
    const a = await connect(srv, 'eph');
    const b = await connect(srv, 'eph');
    a.send({ t: 'search', mode: 'text', textOnly: true });
    await sleep(20);
    b.send({ t: 'search', mode: 'text' });
    assert.deepEqual((await a.quiet(100)).filter((m) => m.t !== 'alone'), []);
    b.send({ t: 'unsearch' });
    await sleep(600);
    b.send({ t: 'search', mode: 'text', textOnly: true });
    assert.equal((await a.type('match')).peer, b.key.id);
    await b.type('match');
    // nouvelle recherche des deux mêmes sockets : pas de ré-appariement
    await sleep(600);
    a.send({ t: 'search', mode: 'text', textOnly: true });
    await sleep(20);
    b.send({ t: 'search', mode: 'text', textOnly: true });
    assert.deepEqual((await a.quiet(150)).filter((m) => m.t !== 'alone'), []);
    a.close();
    b.close();
  });

  test('search refusé pour une connexion principale', async () => {
    const m = await connect(srv, 'main');
    m.send({ t: 'search', mode: 'voice' });
    assert.equal((await m.type('err')).code, 'forbidden');
    m.close();
  });
});

describe('présence entre amis (jetons aveugles)', () => {
  let srv: RunningServer;
  before(async () => (srv = await boot()));
  after(() => srv.close());

  test('deux détenteurs du même jeton se voient en ligne, puis hors ligne', async () => {
    const tok = 'ab'.repeat(16);
    const a = await connect(srv, 'presence');
    const b = await connect(srv, 'presence');
    const stranger = await connect(srv, 'presence');
    a.send({ t: 'presence', tokens: [tok, 'cd'.repeat(16)] });
    stranger.send({ t: 'presence', tokens: ['ef'.repeat(16)] });
    await sleep(30);
    assert.deepEqual(await a.quiet(50), []);
    b.send({ t: 'presence', tokens: [tok] });
    assert.deepEqual(await a.type('presence'), { t: 'presence', token: tok, online: true });
    assert.deepEqual(await b.type('presence'), { t: 'presence', token: tok, online: true });
    assert.deepEqual(await stranger.quiet(50), []);
    b.close();
    assert.deepEqual(await a.type('presence'), { t: 'presence', token: tok, online: false });
    a.close();
    stranger.close();
  });

  test('une connexion presence ne peut pas envoyer de messages', async () => {
    const p = await connect(srv, 'presence');
    p.send({ t: 'send', to: 'a'.repeat(40), env: env(), ref: 'q' });
    assert.equal((await p.type('err')).code, 'forbidden');
    p.close();
  });
});

describe('limitation de débit', () => {
  let srv: RunningServer;
  before(async () => (srv = await boot({ limits: { msgBurst: 10, msgRatePerSec: 1, maxStrikes: 30, connBurst: 5, connRatePerSec: 0.001 } })));
  after(() => srv.close());

  test('flood de trames → err rate puis coupure 4029', async () => {
    const a = await connect(srv);
    for (let i = 0; i < 60; i++) a.send({ t: 'ping' });
    const pongs = await a.quiet(200);
    assert.ok(pongs.filter((m) => m.t === 'pong').length <= 11);
    assert.ok(pongs.some((m) => m.t === 'err' && m.code === 'rate'));
    assert.equal((await a.closed).code, 4029);
  });

  test('trop de connexions depuis la même IP → 4029', async () => {
    const codes: number[] = [];
    const cs: Client[] = [];
    for (let i = 0; i < 8; i++) {
      const c = new Client(srv.port);
      cs.push(c);
      void c.closed.then((r) => codes.push(r.code));
    }
    await sleep(300);
    assert.ok(codes.filter((c) => c === 4029).length >= 2, `codes ${codes}`);
    cs.forEach((c) => c.close());
  });
});
