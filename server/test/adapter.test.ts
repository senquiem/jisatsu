/**
 * Test d'intégration du module client (client/relayTransport.ts) contre le relais Node,
 * avec le VRAI envelope.ts du client (copié depuis ../onde s'il est présent).
 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RunningServer } from '../src/node/server';
import { boot, sleep } from './helpers';

const here = dirname(fileURLToPath(import.meta.url));
const ONDE = process.env.ONDE_SRC ?? join(here, '../../onde/src/services');
const tmp = join(here, '.tmp-client');
const available = existsSync(join(ONDE, 'envelope.ts')) && typeof WebSocket !== 'undefined';

type Env = { from: string; to?: string; type: string; data?: any };

describe('client/relayTransport.ts ↔ relais', { skip: !available && 'client MiSide introuvable' }, () => {
  let srv: RunningServer;
  let mod: any;
  let envelope: any;

  before(async () => {
    mkdirSync(tmp, { recursive: true });
    copyFileSync(join(ONDE, 'envelope.ts'), join(tmp, 'envelope.ts'));
    copyFileSync(join(here, '../client/relayTransport.ts'), join(tmp, 'relayTransport.ts'));
    mod = await import(join(tmp, 'relayTransport.ts'));
    envelope = await import(join(tmp, 'envelope.ts'));
    srv = await boot({ relayHost: null });
  });
  after(() => srv.close());

  const make = async (friends: () => string[] = () => []) => {
    const { identity } = await envelope.generateIdentity(false);
    const t = mod.createRelayTransport({ url: `ws://127.0.0.1:${srv.port}/ws`, friendIds: friends });
    const got: Env[] = [];
    t.subscribe((m: Env) => got.push(m));
    t.addIdentity(identity);
    return { t, id: identity.id as string, got };
  };
  const waitFor = async (got: Env[], pred: (m: Env) => boolean, ms = 4000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const m = got.find(pred);
      if (m) return m;
      await sleep(25);
    }
    throw new Error(`rien reçu ; reçu=${JSON.stringify(got.map((g) => g.type))}`);
  };

  test('message direct signé, présence d’ami via jetons aveugles, file hors ligne', async () => {
    let aId = '';
    let bId = '';
    const a = await make(() => [bId]);
    aId = a.id;
    const b = await make(() => [aId]);
    bId = b.id;
    // Présence : échange de clés pkx puis jetons → chacun voit l'autre « en ligne »
    a.t.send({ from: a.id, type: 'presence', data: {} });
    b.t.send({ from: b.id, type: 'presence', data: {} });
    await waitFor(a.got, (m) => m.type === 'presence' && m.from === b.id, 8000);
    await waitFor(b.got, (m) => m.type === 'presence' && m.from === a.id, 8000);
    // Message direct
    a.t.send({ from: a.id, to: b.id, type: 'dm', data: { o: 'chiffré' } });
    const dm = await waitFor(b.got, (m) => m.type === 'dm');
    assert.equal(dm.from, a.id);
    assert.deepEqual(dm.data, { o: 'chiffré' });
    // Hors ligne : C n'est pas connecté, A lui écrit ; C se connecte plus tard et reçoit
    const { identity: cId } = await envelope.generateIdentity(false);
    a.t.send({ from: a.id, to: cId.id, type: 'dm-hello', data: { b: 'bundle' } });
    await sleep(300);
    const c = mod.createRelayTransport({ url: `ws://127.0.0.1:${srv.port}/ws`, friendIds: () => [] });
    const cGot: Env[] = [];
    c.subscribe((m: Env) => cGot.push(m));
    c.addIdentity(cId);
    const q = await waitFor(cGot, (m) => m.type === 'dm-hello');
    assert.equal(q.from, a.id);
    // Une connexion fermée → l'ami passe hors ligne côté relais (le Lobby l'oublie après 11 s)
    [a, b].forEach((x) => x.t.close());
    c.close();
  });

  test('recherche aléatoire : file serveur → présence simulée → invitation 1:1 entre éphémères', async () => {
    const a = await make();
    const b = await make();
    const { identity: ea } = await envelope.generateIdentity(false);
    const { identity: eb } = await envelope.generateIdentity(false);
    a.t.addIdentity(ea);
    b.t.addIdentity(eb);
    a.t.send({ from: ea.id, type: 'presence', data: { eph: true, mode: 'voice', state: 'searching' } });
    b.t.send({ from: eb.id, type: 'presence', data: { eph: true, mode: 'voice', state: 'searching' } });
    const pa = await waitFor(a.got, (m) => m.type === 'presence' && m.data?.eph === true);
    assert.equal(pa.from, eb.id);
    await waitFor(b.got, (m) => m.type === 'presence' && m.from === ea.id);
    a.t.send({ from: ea.id, to: eb.id, type: 'invite', data: { kind: 'random', mode: 'voice', sid: 'x'.repeat(32), ek: 'k' } });
    const inv = await waitFor(b.got, (m) => m.type === 'invite');
    assert.equal(inv.from, ea.id);
    assert.equal(inv.to, eb.id);
    // l'identité long terme d'un tiers ne peut pas écrire à l'éphémère
    const c = await make();
    c.t.send({ from: c.id, to: eb.id, type: 'invite', data: {} });
    await sleep(200);
    assert.equal(b.got.filter((m) => m.type === 'invite').length, 1);
    // signalement depuis la connexion éphémère qui a rencontré le pair
    assert.equal(await a.t.report({ target: eb.id, reason: 'insultes', evidence: [{ from: 'them', text: 'msg' }] }), true);
    [a, b, c].forEach((x) => x.t.close());
  });
});
