/** Exclusions de mise en relation après signalement / blocage d'un inconnu ({t:'avoid'}). */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { SqlRelayStore } from '../src/core/store';
import type { RunningServer, ServerConfig } from '../src/node/server';
import { openSqlite } from '../src/node/sqlite';
import { boot, type Client, connect, sleep } from './helpers';

const ip = (n: number) => ({ 'X-Forwarded-For': `203.0.113.${n}` });
const eph = (srv: RunningServer, n: number) => connect(srv, 'eph', undefined, ip(n));

async function pair(srv: RunningServer, a: Client, b: Client): Promise<void> {
  a.send({ t: 'search', mode: 'voice' });
  await sleep(20);
  b.send({ t: 'search', mode: 'voice' });
  assert.equal((await a.type('match')).peer, b.key.id);
  await b.type('match');
}

/** Lance la recherche des deux côtés ; renvoie true s'ils ont été appariés. */
async function tryPair(a: Client, b: Client, ms = 250): Promise<boolean> {
  a.send({ t: 'search', mode: 'voice' });
  await sleep(20);
  b.send({ t: 'search', mode: 'voice' });
  try {
    await a.type('match', ms);
    return true;
  } catch {
    return false;
  }
}

const cfg = (over: Partial<ServerConfig> = {}): Partial<ServerConfig> => ({ trustProxy: true, requireTls: false, ...over });

describe('avoid — exclusion de mise en relation', () => {
  test('avoid après la rencontre (nouvelle connexion de la même IP) : plus jamais réappariés, symétrique ; un tiers oui', async () => {
    const srv = await boot(cfg());
    const a = await eph(srv, 1);
    const b = await eph(srv, 2);
    await pair(srv, a, b);
    a.close();
    b.close();
    await sleep(50);
    // Le client a changé de clé éphémère : il exclut depuis une nouvelle connexion, peu après.
    const a2 = await eph(srv, 1);
    a2.send({ t: 'avoid', target: b.key.id, ref: 'x' });
    assert.deepEqual(await a2.type('avoid-ok'), { t: 'avoid-ok', ref: 'x', target: b.key.id });
    const b2 = await eph(srv, 2);
    assert.equal(await tryPair(a2, b2), false, 'A et B ne sont plus appariés');
    assert.equal(await tryPair(b2, a2), false, 'symétrique');
    const c = await eph(srv, 3);
    c.send({ t: 'search', mode: 'voice' });
    const m = await c.type('match');
    assert.ok([a2.key.id, b2.key.id].includes(m.peer), 'un tiers est apparié normalement');
    await srv.close();
  });

  test('un signalement depuis la connexion éphémère exclut aussi', async () => {
    const srv = await boot(cfg());
    const a = await eph(srv, 11);
    const b = await eph(srv, 12);
    await pair(srv, a, b);
    a.send({ t: 'report', reported: b.key.id, reason: 'harassment', ref: 'r' });
    await a.type('report-ok');
    a.close();
    b.close();
    await sleep(50);
    assert.equal(await tryPair(await eph(srv, 11), await eph(srv, 12)), false);
    await srv.close();
  });

  test('seulement ses propres rencontres, et dans le délai ; expire après 24 h', async () => {
    let clock = Date.now();
    const srv = await boot(cfg({ now: () => clock }));
    const a = await eph(srv, 21);
    const b = await eph(srv, 22);
    const stranger = await eph(srv, 23);
    a.send({ t: 'avoid', target: stranger.key.id, ref: 'n' });
    assert.equal((await a.type('err')).code, 'bad-target', 'jamais rencontré');
    await pair(srv, a, b);
    // Connexion toujours ouverte : on peut exclure même longtemps après la mise en relation.
    clock += 60 * 60_000;
    a.send({ t: 'avoid', target: b.key.id, ref: 'live' });
    await a.type('avoid-ok');
    a.close();
    b.close();
    await sleep(50);
    // Nouvelle connexion, mais au-delà de 5 min après la fin : refusé.
    clock += 6 * 60_000;
    const late = await eph(srv, 21);
    late.send({ t: 'avoid', target: b.key.id, ref: 'late' });
    assert.equal((await late.type('err')).code, 'bad-target');
    const p = await connect(srv, 'presence', undefined, ip(21));
    p.send({ t: 'avoid', target: b.key.id, ref: 'p' });
    assert.equal((await p.type('err')).code, 'forbidden');
    // L'exclusion posée tient 24 h.
    const b2 = await eph(srv, 22);
    assert.equal(await tryPair(late, b2), false);
    late.send({ t: 'unsearch' });
    b2.send({ t: 'unsearch' });
    clock += 25 * 3600_000;
    assert.equal(await tryPair(await eph(srv, 21), await eph(srv, 22)), true, 'expirée après 24 h');
    await srv.close();
  });

  test('persistée : survit à un redémarrage du relais', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'miside-avoid-'));
    try {
      let srv = await boot(cfg({ dataDir: dir }));
      const a = await eph(srv, 31);
      const b = await eph(srv, 32);
      await pair(srv, a, b);
      a.send({ t: 'avoid', target: b.key.id });
      await a.type('avoid-ok');
      await srv.close();
      srv = await boot(cfg({ dataDir: dir }));
      assert.equal(await tryPair(await eph(srv, 31), await eph(srv, 32)), false);
      await srv.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('stockage : symétrique, plafond par IP (les plus anciennes sautent), purge', async () => {
    const db = openSqlite(':memory:');
    const st = new SqlRelayStore(db);
    const now = 1_000_000;
    await st.avoidAdd('zz', 'aa', now + 100, now, 3);
    assert.deepEqual(await st.avoidList(now), [{ a: 'aa', b: 'zz', until: now + 100 }]);
    await st.avoidAdd('aa', 'zz', now + 200, now + 1, 3); // même paire dans l'autre sens : une seule ligne
    assert.equal((await st.avoidList(now)).length, 1);
    for (const [i, x] of ['b1', 'b2', 'b3'].entries()) await st.avoidAdd('aa', x, now + 500, now + 10 + i, 3);
    const rows = await st.avoidList(now);
    assert.equal(rows.filter((r) => r.a === 'aa' || r.b === 'aa').length, 3);
    assert.ok(!rows.some((r) => r.b === 'zz'), 'la plus ancienne a sauté');
    await st.purge(now + 1000, 1);
    assert.deepEqual(await st.avoidList(now), []);
    db.close();
  });
});
