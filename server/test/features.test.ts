import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { hmacSha1B64 } from '../src/core/crypto';
import { generateLegalKeyPair, openLegal } from '../src/core/legal';
import { cloudflareTurnProvider, coturnProvider } from '../src/core/turn';
import type { RunningServer } from '../src/node/server';
import { ADMIN, adminFetch, boot, connect, env, newKey, sleep } from './helpers';

describe('file hors ligne (store-and-forward)', () => {
  let srv: RunningServer;
  let clock = Date.now();
  before(async () => (srv = await boot({ now: () => clock, limits: { queueMaxPerRecipient: 3, queueMaxPerSenderPerDay: 100 } })));
  after(() => srv.close());

  test('mis en file si hors ligne, livré à la connexion, supprimé après accusé', async () => {
    const a = await connect(srv);
    const bKey = await newKey();
    a.send({ t: 'send', to: bKey.id, env: env(1), store: true, ref: 'q1' });
    assert.equal((await a.type('ack')).status, 'accepted');
    a.send({ t: 'send', to: bKey.id, env: env(2), store: true, ref: 'q2' });
    assert.equal((await a.type('ack')).status, 'accepted');

    const b = await connect(srv, 'main', bKey);
    const m1 = await b.type('msg');
    const m2 = await b.type('msg');
    assert.equal(m1.queued, true);
    assert.equal(m1.from, a.key.id);
    assert.deepEqual([m1.env, m2.env], [env(1), env(2)]);
    b.send({ t: 'got', qids: [m1.qid, m2.qid] });
    await sleep(50);
    b.close();
    await sleep(50);
    const b2 = await connect(srv, 'main', bKey);
    assert.deepEqual(await b2.quiet(100), [], 'plus rien après accusé');
    b2.close();
    a.close();
  });

  test('non acquitté → relivré à la prochaine connexion', async () => {
    const a = await connect(srv);
    const k = await newKey();
    a.send({ t: 'send', to: k.id, env: env(9), store: true, ref: 'x' });
    await a.type('ack');
    const b = await connect(srv, 'main', k);
    await b.type('msg');
    b.close();
    await sleep(50);
    const b2 = await connect(srv, 'main', k);
    assert.deepEqual((await b2.type('msg')).env, env(9));
    b2.close();
    a.close();
  });

  test('plafond par destinataire et TTL de 30 jours', async () => {
    const a = await connect(srv);
    const k = await newKey();
    for (let i = 0; i < 3; i++) {
      a.send({ t: 'send', to: k.id, env: env(i), store: true, ref: `r${i}` });
      assert.equal((await a.type('ack')).status, 'accepted');
    }
    // File pleine : jeté EN SILENCE (même accusé), pour ne rien révéler du destinataire.
    a.send({ t: 'send', to: k.id, env: env(4), store: true, ref: 'full' });
    assert.deepEqual(await a.type('ack'), { t: 'ack', ref: 'full', status: 'accepted' });
    clock += 31 * 24 * 3600 * 1000; // 31 jours plus tard
    await srv.relay.maintenance();
    const b = await connect(srv, 'main', k);
    assert.deepEqual(await b.quiet(100), [], 'expiré et purgé');
    b.close();
    a.close();
  });

  test('un éphémère ne peut pas déposer en file', async () => {
    const e = await connect(srv, 'eph');
    e.send({ t: 'send', to: 'a'.repeat(40), env: env(), store: true, ref: 'e' });
    assert.equal((await e.type('err')).code, 'forbidden');
    e.close();
  });
});

describe('identifiants TURN éphémères', () => {
  test('coturn : username = expiration:étiquette, password = HMAC-SHA1 du secret', async () => {
    const secret = 'coturn-shared-secret-123456';
    const p = coturnProvider({ secret, urls: ['turns:turn.exemple.fr:5349'], ttlSec: 600 });
    const now = Date.now();
    const { iceServers, ttl } = await p.issue(now);
    assert.equal(ttl, 600);
    const s = iceServers[0];
    const [exp, label] = String(s.username).split(':');
    assert.equal(Number(exp), Math.floor(now / 1000) + 600);
    assert.match(label, /^[0-9a-f]{12}$/);
    assert.equal(s.credential, await hmacSha1B64(secret, String(s.username)));
    const again = await p.issue(now);
    assert.notEqual(again.iceServers[0].username, s.username, 'jamais deux fois la même étiquette');
  });

  test('Cloudflare : appel de l’API generate-ice-servers, STUN écarté', async () => {
    let called = '';
    const fake = (async (url: string, init: RequestInit) => {
      called = `${url} ${(init.headers as Record<string, string>).Authorization} ${init.body}`;
      return new Response(
        JSON.stringify({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }, { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' }] }),
        { status: 201 },
      );
    }) as unknown as typeof fetch;
    const p = cloudflareTurnProvider({ keyId: 'KEY', apiToken: 'TOKEN', ttlSec: 900, fetchImpl: fake });
    const r = await p.issue(Date.now());
    assert.equal(called, 'https://rtc.live.cloudflare.com/v1/turn/keys/KEY/credentials/generate-ice-servers Bearer TOKEN {"ttl":900}');
    assert.deepEqual(r.iceServers, [{ urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' }]);
  });

  test('via le relais : authentifié et limité', async () => {
    const srv = await boot({ turn: coturnProvider({ secret: 'x'.repeat(20), urls: ['turn:t.test:3478'] }), limits: { turnPerMinute: 2 } });
    const c = await connect(srv, 'eph');
    c.send({ t: 'turn' });
    const r = await c.type('turn');
    assert.equal(r.iceServers[0].urls[0], 'turn:t.test:3478');
    c.send({ t: 'turn' });
    await c.type('turn');
    c.send({ t: 'turn' });
    assert.equal((await c.type('err')).code, 'rate');
    const p = await connect(srv, 'presence');
    p.send({ t: 'turn' });
    assert.equal((await p.type('err')).code, 'forbidden');
    c.close();
    p.close();
    await srv.close();
  });
});

describe('signalements, modération, bannissement', () => {
  let srv: RunningServer;
  before(async () => (srv = await boot()));
  after(() => srv.close());

  test('signalement avec preuves → liste admin → ban id + IP → coupé et refusé', async () => {
    const a = await connect(srv, 'eph');
    const b = await connect(srv, 'eph');
    a.send({ t: 'search', mode: 'voice' });
    await sleep(20);
    b.send({ t: 'search', mode: 'voice' });
    await a.type('match');
    await b.type('match');
    const evidence = [{ from: 'them', text: 'message insultant', at: 1 }];
    a.send({ t: 'report', reported: b.key.id, reason: 'harassment', details: 'insultes', evidence, ref: 'rep1' });
    const ok = await a.type('report-ok');
    assert.equal(ok.ref, 'rep1');

    const list = await adminFetch(srv, '/admin/reports');
    assert.equal(list.status, 200);
    const rep = list.body.find((r: { ref: string }) => r.ref === ok.id);
    assert.equal(rep.reported, b.key.id);
    assert.equal(rep.reporter, a.key.id);
    assert.equal(rep.wasPeer, true);
    assert.deepEqual(JSON.parse(rep.evidence), evidence);
    assert.match(rep.reportedIpHash, /^[0-9a-f]{32}$/);

    const ban = await adminFetch(srv, '/admin/bans', { method: 'POST', body: JSON.stringify({ report: ok.id, days: 7, ip: true, reason: 'harcèlement' }) });
    assert.equal(ban.status, 200);
    assert.ok(ban.body.kicked >= 1);
    assert.equal((await b.closed).code, 4030);
    // l'IP (ici 127.0.0.1, partagée par tous les clients du test) est bannie : nouvelle connexion refusée
    const { Client } = await import('./helpers');
    const c = new Client(srv.port);
    assert.equal((await c.closed).code, 4003);
    const bans = await adminFetch(srv, '/admin/bans');
    assert.equal(bans.body.length, 2);
    const ipBan = bans.body.find((x: { kind: string }) => x.kind === 'ip');
    await adminFetch(srv, `/admin/bans/ip/${ipBan.value}`, { method: 'DELETE' });
    const d = await connect(srv, 'main');
    d.close();
    // l'id, lui, reste banni
    const again = new Client(srv.port);
    const { authMessage } = await import('../src/core/protocol');
    const ch = await again.type('challenge');
    again.send({ t: 'auth', kind: 'eph', pub: b.key.pub, sig: await b.key.sign(authMessage('relay.test', 'eph', ch.nonce)) });
    assert.equal((await again.closed).code, 4003);
    const res = await adminFetch(srv, `/admin/reports/${ok.id}/resolve`, { method: 'POST', body: JSON.stringify({ note: 'banni 7 j' }) });
    assert.equal(res.status, 200);
    assert.equal((await adminFetch(srv, '/admin/reports')).body.length, 0);
    a.close();
  });

  test('raison invalide / preuves trop lourdes / limite de débit', async () => {
    const a = await connect(srv, 'main');
    a.send({ t: 'report', reported: 'b'.repeat(40), reason: 'nope', ref: 'a' });
    assert.equal((await a.type('err')).code, 'bad-reason');
    a.send({ t: 'report', reported: 'b'.repeat(40), reason: 'spam', evidence: 'x'.repeat(40_000), ref: 'b' });
    assert.equal((await a.type('err')).code, 'too-large');
    for (let i = 0; i < 5; i++) {
      a.send({ t: 'report', reported: 'b'.repeat(40), reason: 'spam', ref: `ok${i}` });
      await a.type('report-ok');
    }
    a.send({ t: 'report', reported: 'b'.repeat(40), reason: 'spam', ref: 'z' });
    assert.equal((await a.type('err')).code, 'rate');
    a.close();
  });

  test('API admin : jeton requis', async () => {
    assert.equal((await adminFetch(srv, '/admin/reports', {}, 'mauvais-jeton-mauvais-jeton')).status, 401);
    assert.equal((await adminFetch(srv, '/admin/stats', {}, ADMIN)).status, 200);
  });
});

describe('journal légal (décret 2021-1362)', () => {
  test('IP, port, horodatage, id de connexion — chiffrés, sans contenu, en ajout seul', async () => {
    const keys = await generateLegalKeyPair();
    const srv = await boot({ legalPublicKey: keys.publicKey });
    const a = await connect(srv);
    const b = await connect(srv);
    a.send({ t: 'send', to: b.key.id, env: { v: 2, p: 'CONTENU-SECRET', s: 's', k: 'k' }, ref: 'x' });
    await b.type('msg');
    a.close();
    await sleep(100);
    const rows = srv.legal.export(0, Date.now() + 1000);
    const evs = rows.map((r) => r.ev);
    assert.ok(evs.includes('open') && evs.includes('auth') && evs.includes('close'));
    const blob = JSON.stringify(rows);
    assert.ok(!blob.includes('CONTENU-SECRET'), 'jamais de contenu');
    assert.ok(!blob.includes(b.key.id), 'id chiffré, et jamais le destinataire');
    assert.ok(!blob.includes('127.0.0.1'), 'IP chiffrée au repos');
    const auth = rows.find((r) => r.ev === 'auth' && r.data.startsWith('enc1:'));
    assert.ok(auth);
    const clear = JSON.parse(await openLegal(keys.privateKey, auth!.data));
    assert.ok(['127.0.0.1', '::ffff:127.0.0.1'].includes(clear.ip));
    assert.equal(typeof clear.port, 'number');
    assert.match(clear.subject, /^[0-9a-f]{40}$/);
    // ajout seul : ni modification, ni suppression avant 1 an
    const db = (srv.legal as unknown as { db: { query: (s: string) => unknown } }).db;
    assert.throws(() => db.query("UPDATE connection_log SET data = 'x'"), /ajout seul/);
    assert.throws(() => db.query('DELETE FROM connection_log'), /conservation 1 an/);
    b.close();
    await srv.close();
  });
});
