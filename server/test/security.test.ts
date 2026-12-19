/**
 * Régressions des correctifs de la revue de sécurité (H1–H3, M1, L1, L2, L5).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import WebSocket from 'ws';
import { generateLegalKeyPair } from '../src/core/legal';
import { originAllowed, parseOrigins } from '../src/core/origin';
import { Buckets } from '../src/core/ratelimit';
import { coturnProvider } from '../src/core/turn';
import { adminFetch, boot, Client, connect, env, newKey, sleep } from './helpers';

const rows = (srv: { legal: { export(a: number, b: number): Array<{ ev: string }> } }) => srv.legal.export(0, Date.now() + 60_000);

/** Ouvre une WebSocket brute et renvoie le code HTTP de refus (ou 101 si acceptée). */
function upgradeStatus(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((ok) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    ws.on('upgrade', () => {
      ok(101);
      ws.terminate();
    });
    ws.on('unexpected-response', (_req, res) => ok(res.statusCode ?? 0));
    ws.on('error', () => undefined);
  });
}

describe('H1 — journal légal : rien pour les connexions refusées d’emblée', () => {
  test('flood limité par débit → aucune ligne ; connexion acceptée → open/auth/close', async () => {
    const kp = await generateLegalKeyPair();
    const srv = await boot({ legalPublicKey: kp.publicKey, limits: { connBurst: 3, connRatePerSec: 0.0001 } });
    const ok = await connect(srv, 'main');
    ok.close();
    await sleep(80);
    assert.deepEqual(
      rows(srv).map((r) => r.ev),
      ['open', 'auth', 'close'],
    );
    const codes: number[] = [];
    await Promise.all(
      Array.from({ length: 200 }, async () => {
        const c = new Client(srv.port);
        codes.push((await c.closed).code);
      }),
    );
    await sleep(100);
    const rejected = codes.filter((c) => c === 4029).length;
    assert.ok(rejected >= 195, `rejetées : ${rejected}`);
    const evs = rows(srv).map((r) => r.ev);
    // Au plus les 2 connexions restantes de la rafale (open + close chacune).
    assert.ok(evs.length <= 3 + 4, `lignes : ${evs.length}`);
    assert.equal(evs.filter((e) => e === 'open').length, evs.filter((e) => e === 'close').length);
    await srv.close();
  });

  test('IP bannie → refusée sans écrire au journal', async () => {
    const srv = await boot();
    const a = await connect(srv, 'main');
    const b = await connect(srv, 'main');
    a.send({ t: 'report', reported: b.key.id, reason: 'spam', ref: 'r' });
    const ref = (await a.type('report-ok')).id;
    const ban = await adminFetch(srv, '/admin/bans', { method: 'POST', body: JSON.stringify({ report: ref, days: 1, ip: true, reason: 'test' }) });
    assert.equal(ban.status, 200);
    await sleep(80);
    const before = rows(srv).length;
    const c = new Client(srv.port);
    assert.equal((await c.closed).code, 4003);
    await sleep(50);
    assert.equal(rows(srv).length, before, 'aucune ligne pour la connexion bannie');
    a.close();
    await srv.close();
  });
});

describe('H2 — file hors ligne : plafonds', () => {
  test('par couple (expéditeur, destinataire) : un inconnu ne bloque pas les amis', async () => {
    const srv = await boot({ limits: { queueMaxPerPair: 5, queueMaxPerRecipient: 50 } });
    const victim = await newKey();
    const attacker = await connect(srv);
    for (let i = 0; i < 20; i++) {
      attacker.send({ t: 'send', to: victim.id, env: env(i), store: true, ref: `a${i}` });
      assert.equal((await attacker.type('ack')).status, 'accepted');
    }
    const friend = await connect(srv);
    friend.send({ t: 'send', to: victim.id, env: { hi: 1 }, store: true, ref: 'f' });
    await friend.type('ack');
    const v = await connect(srv, 'main', victim);
    const got = await v.quiet(200);
    assert.equal(got.filter((m) => m.from === attacker.key.id).length, 5);
    assert.equal(got.filter((m) => m.from === friend.key.id).length, 1);
    await srv.close();
  });

  test('par IP et par jour (nombre et octets), même en changeant de clé', async () => {
    const srv = await boot({ limits: { queueMaxPerIpPerDay: 6, queueMaxBytesPerIpPerDay: 1_000_000 } });
    for (let k = 0; k < 3; k++) {
      const c = await connect(srv);
      for (let i = 0; i < 4; i++) {
        c.send({ t: 'send', to: (await newKey()).id, env: env(i), store: true, ref: `q${i}` });
        assert.equal((await c.type('ack')).status, 'accepted');
      }
      c.close();
    }
    assert.equal((await adminFetch(srv, '/admin/stats')).body.queued, 6);
    await srv.close();

    const srv2 = await boot({ limits: { queueMaxBytesPerIpPerDay: 30_000 } });
    const c = await connect(srv2);
    for (let i = 0; i < 10; i++) {
      c.send({ t: 'send', to: (await newKey()).id, env: { b: 'x'.repeat(10_000) }, store: true, ref: `b${i}` });
      await c.type('ack');
    }
    const st = (await adminFetch(srv2, '/admin/stats')).body;
    assert.ok(st.queuedBytes <= 30_000 && st.queued === 2, JSON.stringify(st));
    await srv2.close();
  });

  test('plafond global (octets) et taille max d’une enveloppe stockée', async () => {
    const srv = await boot({ limits: { queueMaxTotalBytes: 25_000, storedEnvelopeMaxBytes: 12_000 } });
    const c = await connect(srv);
    for (let i = 0; i < 5; i++) {
      c.send({ t: 'send', to: (await newKey()).id, env: { b: 'x'.repeat(10_000) }, store: true, ref: `g${i}` });
      assert.equal((await c.type('ack')).status, 'accepted');
    }
    assert.equal((await adminFetch(srv, '/admin/stats')).body.queued, 2);
    // Trop gros pour la file : refusé QUE le destinataire soit en ligne ou non (pas d'oracle).
    const online = await connect(srv);
    for (const to of [online.key.id, (await newKey()).id]) {
      c.send({ t: 'send', to, env: { b: 'x'.repeat(13_000) }, store: true, ref: 'big' });
      assert.equal((await c.type('err')).code, 'too-large');
    }
    // Sans « store », la limite générale (80 Kio) s'applique toujours au direct.
    c.send({ t: 'send', to: online.key.id, env: { b: 'x'.repeat(13_000) }, ref: 'direct' });
    assert.equal((await c.type('ack')).status, 'accepted');
    assert.ok(await online.type('msg'));
    await srv.close();
  });

  test('le plus gros envoi légitime à stocker (≈ 5 Kio) passe sous storedEnvelopeMaxBytes par défaut', async () => {
    const srv = await boot();
    const c = await connect(srv);
    const wire = { v: 2, p: JSON.stringify({ data: { o: { t: 0, b: 'A'.repeat(4600) } } }), s: 'S'.repeat(88), k: 'K'.repeat(88) };
    c.send({ t: 'send', to: (await newKey()).id, env: wire, store: true, ref: 'legit' });
    assert.equal((await c.type('ack')).status, 'accepted');
    assert.equal((await adminFetch(srv, '/admin/stats')).body.queued, 1);
    await srv.close();
  });
});

describe('M1 — accusé identique en ligne / hors ligne / file pleine / quota', () => {
  test('aucun oracle de présence', async () => {
    const srv = await boot({ limits: { queueMaxPerSenderPerDay: 2, queueMaxPerPair: 1 } });
    const spy = await connect(srv);
    const victim = await newKey();
    const probe = async (store: boolean) => {
      const ref = `p${Math.random().toString(36).slice(2, 8)}`;
      spy.send({ t: 'send', to: victim.id, env: env(), ref, store });
      return spy.next((m) => m.ref === ref);
    };
    // Épuise le quota quotidien de l'espion vers d'autres destinataires.
    for (let i = 0; i < 3; i++) await probe(true);
    const offline = [await probe(false), await probe(true)];
    const v = await connect(srv, 'main', victim);
    const online = [await probe(false), await probe(true)];
    v.close();
    await sleep(80);
    const left = [await probe(false), await probe(true)];
    for (const r of [...offline, ...online, ...left]) assert.deepEqual({ t: r.t, status: r.status }, { t: 'ack', status: 'accepted' });
    await srv.close();
  });
});

describe('H3 — TURN : limite par IP en plus de la limite par connexion', () => {
  test('25 connexions éphémères depuis une IP → au plus 30 identifiants', async () => {
    const srv = await boot({ turn: coturnProvider({ secret: 's'.repeat(32), urls: ['turn:x:3478'] }), limits: { connBurst: 40 } });
    let n = 0;
    for (let k = 0; k < 25; k++) {
      const c = await connect(srv, 'eph');
      for (let i = 0; i < 10; i++) {
        c.send({ t: 'turn' });
        const m = await c.next((x) => x.t === 'turn' || x.t === 'err');
        if (m.t === 'turn') n++;
      }
      c.close();
    }
    assert.equal(n, 30);
    await srv.close();
  });
});

describe('L1 — échecs d’authentification limités par IP', () => {
  test('au-delà de la rafale, les nouvelles connexions sont refusées (sans journal)', async () => {
    const srv = await boot({ limits: { authFailBurst: 3 } });
    for (let i = 0; i < 3; i++) {
      const c = new Client(srv.port);
      await c.type('challenge');
      c.send({ t: 'auth', kind: 'main', pub: 'AAAA', sig: 'AAAA' });
      assert.equal((await c.closed).code, 4001);
    }
    await sleep(50);
    const before = rows(srv).length;
    const c = new Client(srv.port);
    assert.deepEqual(await c.closed, { code: 4029, reason: 'auth-failures' });
    await sleep(50);
    assert.equal(rows(srv).length, before);
    await srv.close();
  });

  test('Buckets.peek ne consomme pas', () => {
    const b = new Buckets(0, 2);
    assert.ok(b.peek('k', 0));
    assert.ok(b.take('k', 0));
    assert.ok(b.peek('k', 0));
    assert.ok(b.peek('k', 0));
    assert.ok(b.take('k', 0));
    assert.ok(!b.peek('k', 0));
  });
});

describe('L2 — jetons de présence uniquement sur une connexion « presence »', () => {
  test('main et eph → forbidden', async () => {
    const srv = await boot();
    for (const kind of ['main', 'eph'] as const) {
      const c = await connect(srv, kind);
      c.send({ t: 'presence', tokens: ['ab'.repeat(16)] });
      assert.equal((await c.type('err')).code, 'forbidden');
      c.close();
    }
    assert.equal(srv.relay.stats().presenceTokens, 0);
    await srv.close();
  });
});

describe('L5 — origine', () => {
  test('parseOrigins / originAllowed', () => {
    assert.deepEqual(parseOrigins(''), []);
    assert.deepEqual(parseOrigins('*'), []);
    assert.deepEqual(parseOrigins(' https://Senquiem.github.io/ , https://b.test'), ['https://senquiem.github.io', 'https://b.test']);
    const allowed = parseOrigins('https://senquiem.github.io');
    assert.ok(originAllowed(allowed, 'https://senquiem.github.io'));
    assert.ok(originAllowed(allowed, undefined), 'pas d’en-tête : client hors navigateur');
    assert.ok(!originAllowed(allowed, 'https://evil.example'));
    assert.ok(!originAllowed(allowed, 'null'));
    assert.ok(originAllowed([], 'https://whatever.example'));
  });

  test('serveur : bonne origine / sans origine acceptées, autre origine → 403', async () => {
    const srv = await boot({ allowedOrigins: ['https://senquiem.github.io'] });
    assert.equal(await upgradeStatus(srv.port, { Origin: 'https://senquiem.github.io' }), 101);
    assert.equal(await upgradeStatus(srv.port, {}), 101);
    assert.equal(await upgradeStatus(srv.port, { Origin: 'https://evil.example' }), 403);
    // Client authentifié avec la bonne origine : fonctionne de bout en bout.
    const c = await connect(srv, 'main', undefined, { Origin: 'https://senquiem.github.io' });
    c.close();
    await srv.close();
  });
});

describe('déploiement — coturn, compose, install.sh (H3, M2, L3, L4, M5)', () => {
  const root = new URL('..', import.meta.url);
  const read = (p: string) => readFileSync(new URL(p, root), 'utf8');

  test('docker-compose : secret hors ligne de commande, pas de journaux, capacités, anti-SSRF', () => {
    const y = read('deploy/docker-compose.yml');
    const coturn = y.slice(y.indexOf('  coturn:'), y.indexOf('\nvolumes:'));
    assert.ok(!/--static-auth-secret|TURN_SECRET}/.test(coturn), 'secret jamais sur la ligne de commande de coturn');
    assert.match(coturn, /COTURN_CONF.*:\/etc\/coturn\/turnserver\.conf:ro/);
    assert.ok(!/^\s*- -n\s*$/m.test(coturn), '-n désactiverait le fichier de configuration');
    for (const flag of ['--no-tcp-relay', '--no-stdout-log', '--log-file=/dev/null', '--no-multicast-peers']) assert.ok(coturn.includes(`- ${flag}`), flag);
    assert.ok(!/^\s*- --log-file=stdout/m.test(coturn));
    assert.match(coturn, /cap_drop: \[ALL\]/);
    assert.match(coturn, /cap_add: \[SETUID, SETGID, NET_BIND_SERVICE\]/);
    assert.match(coturn, /no-new-privileges:true/);
    for (const svc of ['relay', 'coturn']) {
      const block = y.slice(y.indexOf(`  ${svc}:`));
      assert.match(block.slice(0, 3000), /mem_limit: \d+m/, `${svc} mem_limit`);
      assert.match(block.slice(0, 3000), /pids_limit: \d+/, `${svc} pids_limit`);
    }
    for (const r of [
      '${EXTERNAL_IP}',
      '::',
      '::ffff:0.0.0.0-::ffff:255.255.255.255',
      '64:ff9b::-64:ff9b::ffff:ffff',
      '192.0.0.0-192.0.0.255',
      '198.18.0.0-198.19.255.255',
      '240.0.0.0-255.255.255.255',
    ])
      assert.ok(coturn.includes(`--denied-peer-ip=${r}`), r);
    // Piège YAML : un élément de liste non cité qui finit par « : » devient une table, pas une chaîne.
    const bad = y.split('\n').filter((l) => /^\s*- [^"'#].*:\s*$/.test(l));
    assert.deepEqual(bad, []);
    assert.match(y, /ALLOWED_ORIGINS: \$\{APP_ORIGIN:-https:\/\/senquiem\.github\.io\}/);
  });

  test('install.sh : syntaxe, lecture complète avant exécution, garde-fous', () => {
    execFileSync('bash', ['-n', fileURLToPath(new URL('install.sh', root))]);
    const sh = read('install.sh');
    assert.match(sh, /^main "\$@" <\/dev\/null$/m);
    assert.ok(!sh.includes('/tmp/miside-smoke.log'), 'mktemp, pas de nom fixe dans /tmp');
    assert.match(sh, /SMOKE_LOG=\$\(mktemp/);
    // L4 : plus de régénération de la clé légale sur le seul critère SECRETS_SHOWN.
    assert.ok(!sh.includes('if [ -z "$LEGAL_LOG_PUBLIC_KEY" ] || [ "$SECRETS_SHOWN" != 1 ]; then'));
    assert.match(sh, /ROWS=\$\(legal_rows\)/);
    // M5 : SSH autorisé AVANT l'activation d'ufw ; durcissement SSH conditionné aux clés et validé par sshd -t.
    assert.ok(sh.indexOf('ufw allow "$p/tcp"') < sh.indexOf('ufw --force enable'));
    assert.ok(sh.indexOf('elif [ -z "$KEY_USER" ]') < sh.indexOf('PasswordAuthentication no'));
    assert.match(sh, /if sshd -t/);
    assert.match(sh, /Automatic-Reboot-Time "04:30"/);
    assert.match(sh, /miside-update\.timer/);
    // L5 : origine par défaut appliquée même si .env existe avec APP_ORIGIN vide.
    assert.match(sh, /\[ -n "\$APP_ORIGIN" \] \|\| APP_ORIGIN=\$DEFAULT_APP_ORIGIN/);
  });
});
