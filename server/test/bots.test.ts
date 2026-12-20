import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { BotBrain, parseGuard, PERSONAS, scrub, splitReply } from '../src/core/bots';
import type { RunningServer } from '../src/node/server';
import { boot, connect, sleep, adminFetch } from './helpers';

type Call = { url: string; body: any };

/** Faux fournisseur compatible OpenAI : chat/completions (personnage + garde). */
function mockAi(opts: { reply?: string; guard?: (msgs: any[]) => string; status?: number; delayMs?: number; guardDelayMs?: number; primary429?: boolean } = {}) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ url: String(url), body });
    if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (opts.delayMs) {
      await new Promise((ok, ko) => {
        const t = setTimeout(ok, opts.delayMs);
        init?.signal?.addEventListener('abort', () => (clearTimeout(t), ko(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
      });
    }
    const guardCall = String(body.messages?.[0]?.content ?? '').includes('classificateur');
    if (guardCall && opts.guardDelayMs) {
      await new Promise((ok, ko) => {
        const t = setTimeout(ok, opts.guardDelayMs);
        init?.signal?.addEventListener('abort', () => (clearTimeout(t), ko(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
      });
    }
    if (opts.status) return new Response('{"error":"x"}', { status: opts.status });
    const isGuard = String(body.messages?.[0]?.content ?? '').includes('classificateur');
    if (!isGuard && opts.primary429 && body.model === 'primary') return new Response('{}', { status: 429, headers: { 'retry-after': '30' } });
    const content = isGuard ? (opts.guard?.(body.messages) ?? 'safe') : (opts.reply ?? 'ah ouais grave\net toi tu fais quoi ce soir ?');
    return Response.json({ choices: [{ message: { content } }] });
  }) as typeof fetch;
  return { fn, calls };
}

const lea = PERSONAS[0];
const brain = (o: Partial<ConstructorParameters<typeof BotBrain>[0]> = {}) => new BotBrain({ apiKey: 'test-key-0123456789', model: 'primary', fallbackModel: 'small', guardModel: 'guard', ...o });

describe('personnages IA : cerveau', () => {
  it('5 personnages adultes : 3 filles, 2 garçons, pseudos réalistes', () => {
    assert.equal(PERSONAS.length, 5);
    assert.equal(PERSONAS.filter((p) => p.gender === 'f').length, 3);
    assert.ok(PERSONAS.every((p) => p.age >= 19 && p.age <= 26));
    assert.ok(PERSONAS.every((p) => !/bot|ia\b|ai\b/i.test(p.pseudo)));
  });

  it('réponse courte, historique envoyé, consignes de sécurité dans le système', async () => {
    const ai = mockAi();
    const r = await brain({ fetch: ai.fn }).reply(lea, [{ r: 'u', c: 'salut ça va ?' }]);
    assert.deepEqual(r.parts, ['ah ouais grave', 'et toi tu fais quoi ce soir ?']);
    const chat = ai.calls.find((c) => c.body.model === 'primary');
    assert.ok(chat);
    assert.ok(chat.url.endsWith('/chat/completions'));
    assert.ok(chat.body.max_completion_tokens <= 120);
    assert.match(chat.body.messages[0].content, /3114/);
    assert.match(chat.body.messages[0].content, /Ne prétends JAMAIS être humain/);
    assert.equal(ai.calls.filter((c) => c.body.model === 'guard').length, 2, 'garde sur entrée ET sortie');
  });

  it('idées suicidaires : 3114 sans appeler le modèle', async () => {
    const ai = mockAi();
    const r = await brain({ fetch: ai.fn }).reply(lea, [{ r: 'u', c: "j'ai envie de mourir" }]);
    assert.match(r.parts.join(' '), /3114/);
    assert.equal(ai.calls.length, 0);
  });

  it('garde « unsafe S12 » sur l’entrée : refus poli, la réponse du personnage est jetée', async () => {
    const ai = mockAi({ guard: () => 'unsafe\nS12', reply: 'REPONSE_PERSONNAGE' });
    const r = await brain({ fetch: ai.fn }).reply(lea, [{ r: 'u', c: 'on se fait un truc ?' }]);
    assert.equal(r.kind, 'safety');
    assert.ok(!r.parts.join(' ').includes('REPONSE_PERSONNAGE'));
  });

  it('garde « unsafe » sur la sortie : réponse remplacée', async () => {
    const ai = mockAi({ guard: (m) => (m.some((x: any) => x.role === 'assistant') ? 'unsafe\nS10' : 'safe') });
    const r = await brain({ fetch: ai.fn }).reply(lea, [{ r: 'u', c: 'tu penses quoi des gens ?' }]);
    assert.equal(r.kind, 'flagged-out');
  });

  it('mineur + contenu sexuel : fin de discussion', async () => {
    const ai = mockAi();
    const r = await brain({ fetch: ai.fn }).reply(lea, [
      { r: 'u', c: "j'ai 14 ans" },
      { r: 'b', c: 'ok' },
      { r: 'u', c: 'envoie des nudes' },
    ]);
    assert.equal(r.end, true);
  });

  it('mineur : consigne « strictement amical » ajoutée', async () => {
    const ai = mockAi();
    await brain({ fetch: ai.fn }).reply(lea, [{ r: 'u', c: 'je suis en 3e et je galère' }]);
    assert.match(ai.calls.find((c) => c.body.model === 'primary')!.body.messages[0].content, /semble mineure/);
  });

  it('garde indisponible (429) : on continue avec le filtre local seul', async () => {
    let n = 0;
    const fn = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.model === 'guard') return new Response('{}', { status: 429 });
      n++;
      return Response.json({ choices: [{ message: { content: 'yes' } }] });
    }) as unknown as typeof fetch;
    const b = brain({ fetch: fn });
    const r = await b.reply(lea, [{ r: 'u', c: 'hello' }]);
    assert.deepEqual(r.parts, ['yes']);
    assert.equal(n, 1);
    await b.reply(lea, [{ r: 'u', c: 'hello' }]);
    assert.ok(b.counters.guardSkipped >= 1, 'garde en pause après le 429');
  });

  it('quota (429) sur le modèle principal : modèle de repli', async () => {
    const ai = mockAi({ primary429: true });
    const r = await brain({ fetch: ai.fn, guardModel: 'off' }).reply(lea, [{ r: 'u', c: 'yo' }]);
    assert.equal(r.kind, 'ok');
    assert.ok(ai.calls.some((c) => c.body.model === 'small'));
  });

  it('délai dépassé : pas de fausse réplique (kind down, aucun message)', async () => {
    const ai = mockAi({ delayMs: 500 });
    const r = await brain({ fetch: ai.fn, timeoutMs: 80 }).reply(lea, [{ r: 'u', c: 'yo' }]);
    assert.equal(r.kind, 'down');
    assert.equal(r.parts.length, 0);
  });

  it('garde lente : ne bloque pas la réponse', async () => {
    const ai = mockAi({ guardDelayMs: 6000 });
    const t0 = Date.now();
    const r = await brain({ fetch: ai.fn, timeoutMs: 15000 }).reply(lea, [{ r: 'u', c: 'yo' }]);
    assert.equal(r.kind, 'ok');
    assert.ok(Date.now() - t0 < 5500);
  });

  it('liens, numéros, e-mails, @pseudos retirés', () => {
    assert.equal(scrub('va sur https://x.io ou www.a.fr, mon 06 12 34 56 78, a@b.fr, @lea_insta ok'), 'va sur ou mon , , ok');
    assert.equal(scrub('ajoute moi sur snap.com/lea'), 'ajoute moi sur');
  });

  it('découpage en 2 messages max', () => {
    assert.deepEqual(splitReply('a\nb\nc'), ['a', 'b c']);
    assert.deepEqual(splitReply('- "salut"'), ['salut']);
  });

  it('lecture du verdict de garde', () => {
    assert.deepEqual(parseGuard('safe'), { safe: true });
    assert.deepEqual(parseGuard('unsafe\nS1,S12'), { safe: false, codes: ['S1', 'S12'] });
    assert.equal(parseGuard('???'), null);
  });

  it('historique : refuse un message utilisateur trop long, plafonne le reste', () => {
    assert.equal(BotBrain.sanitize([{ r: 'u', c: 'x'.repeat(501) }]), null);
    assert.equal(BotBrain.sanitize([{ r: 'b', c: 'hey' }]), null, 'le dernier message doit être de l’utilisateur');
    const long = Array.from({ length: 80 }, (_, i) => ({ r: i % 2 ? 'b' : 'u', c: 'y'.repeat(400) })).concat([{ r: 'u', c: 'fin' }]);
    const h = BotBrain.sanitize(long)!;
    assert.ok(h.length <= 30 && h.reduce((n, t) => n + t.c.length, 0) <= 6000);
  });
});

describe('personnages IA : relais', () => {
  let srv: RunningServer | null = null;
  after(async () => srv?.close());

  it('sans clé : {t:alone, bots:false}, trame bot refusée', async () => {
    srv = await boot({ ai: { apiKey: null } });
    const a = await connect(srv, 'eph');
    a.send({ t: 'search', mode: 'text' });
    const m = await a.type('alone');
    assert.equal(m.bots, false);
    assert.equal(m.personas, undefined);
    a.send({ t: 'bot', persona: 'lea', history: [{ r: 'u', c: 'yo' }], ref: 'r1' });
    assert.equal((await a.type('err')).code, 'bot-off');
    a.close();
    await srv.close();
    srv = null;
  });

  it('avec clé : alone + personnages, réponse, puis 2 humains toujours appariés', async () => {
    const ai = mockAi();
    srv = await boot({ ai: { apiKey: 'test-key-0123456789', model: 'primary', guardModel: 'off', fetch: ai.fn } });
    const a = await connect(srv, 'eph');
    a.send({ t: 'search', mode: 'text' });
    const alone = await a.type('alone');
    assert.equal(alone.bots, true);
    assert.equal(alone.personas.length, 5);
    assert.ok(!('prompt' in alone.personas[0]), 'la consigne reste sur le serveur');
    // Une 2e personne qui cherche est appariée avec la 1re (qui reste dans la file pendant l'IA).
    const b = await connect(srv, 'eph');
    b.send({ t: 'search', mode: 'text' });
    assert.ok(await a.type('match'));
    assert.ok(await b.type('match'));
    assert.equal(b.inbox.filter((m) => m.t === 'alone').length, 0, 'pas de « alone » quand quelqu’un attend');
    // Discussion avec l'IA (connexion éphémère dédiée).
    const c = await connect(srv, 'eph');
    c.send({ t: 'bot', persona: 'jade', history: [{ r: 'u', c: 'salut' }], ref: 'q1' });
    const r = await c.type('bot-reply');
    assert.equal(r.ref, 'q1');
    assert.deepEqual(r.parts, ['ah ouais grave', 'et toi tu fais quoi ce soir ?']);
    // Personnage inconnu, depuis une connexion « main » : refusés.
    c.send({ t: 'bot', persona: 'nope', history: [{ r: 'u', c: 'salut' }], ref: 'q2' });
    assert.equal((await c.type('err')).code, 'bad-persona');
    const main = await connect(srv, 'main');
    main.send({ t: 'bot', persona: 'lea', history: [{ r: 'u', c: 'salut' }], ref: 'q3' });
    assert.equal((await main.type('err')).code, 'forbidden');
    // Statistiques : compteurs seulement.
    const st = await adminFetch(srv, '/admin/stats');
    assert.equal(st.body.bots.enabled, true);
    assert.equal(st.body.bots.requestsToday, 1);
    assert.ok(!JSON.stringify(st.body).includes('salut'));
    for (const x of [a, b, c, main]) x.close();
    await srv.close();
    srv = null;
  });

  it('limites : par connexion, par IP, plafond du jour', async () => {
    const ai = mockAi();
    srv = await boot({ ai: { apiKey: 'test-key-0123456789', guardModel: 'off', fetch: ai.fn, connBurst: 2, connEverySec: 60, ipPer10Min: 3, dailyMax: 4 } });
    const ask = async (c: Awaited<ReturnType<typeof connect>>, ref: string) => {
      c.send({ t: 'bot', persona: 'hugo', history: [{ r: 'u', c: 'yo' }], ref });
      return c.next((m) => m.ref === ref);
    };
    const c1 = await connect(srv, 'eph');
    assert.equal((await ask(c1, 'a')).t, 'bot-reply');
    assert.equal((await ask(c1, 'b')).t, 'bot-reply');
    assert.equal((await ask(c1, 'c')).code, 'bot-rate', 'rafale par connexion épuisée');
    const c2 = await connect(srv, 'eph');
    assert.equal((await ask(c2, 'd')).t, 'bot-reply');
    assert.equal((await ask(c2, 'e')).code, 'bot-rate', '3 par IP / 10 min');
    const st = await adminFetch(srv, '/admin/stats');
    assert.equal(st.body.bots.requestsToday, 3);
    assert.ok(st.body.bots.rateLimited >= 2);
    // Message trop long : refusé avant tout appel.
    c2.send({ t: 'bot', persona: 'hugo', history: [{ r: 'u', c: 'x'.repeat(600) }], ref: 'f' });
    assert.equal((await c2.next((m) => m.ref === 'f')).code, 'bad-history');
    c1.close();
    c2.close();
    await srv.close();
    srv = null;
  });

  it('plafond du jour atteint : alone {bots:false}', async () => {
    const ai = mockAi();
    srv = await boot({ ai: { apiKey: 'test-key-0123456789', guardModel: 'off', fetch: ai.fn, dailyMax: 1 } });
    const c = await connect(srv, 'eph');
    c.send({ t: 'bot', persona: 'rayan', history: [{ r: 'u', c: 'yo' }], ref: 'a' });
    assert.equal((await c.type('bot-reply')).ref, 'a');
    await sleep(20);
    c.send({ t: 'bot', persona: 'rayan', history: [{ r: 'u', c: 'yo' }], ref: 'b' });
    assert.equal((await c.type('err')).code, 'bot-limit');
    const d = await connect(srv, 'eph');
    d.send({ t: 'search', mode: 'voice' });
    assert.equal((await d.type('alone')).bots, false);
    c.close();
    d.close();
    await srv.close();
    srv = null;
  });
});

describe('personnages IA : modèles retirés', () => {
  it('modèles configurés en 404 : bascule sur un modèle trouvé dans /models', async () => {
    const calls: string[] = [];
    const fn = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/models')) return Response.json({ data: [{ id: 'openai/gpt-oss-safeguard-20b' }, { id: 'whisper-large-v3' }, { id: 'qwen/qwen3.8-27b' }] });
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push(body.model);
      if (body.model === 'old-a' || body.model === 'old-b') return new Response('{"error":{"code":"model_not_found"}}', { status: 404 });
      return Response.json({ choices: [{ message: { content: 'yo ça va et toi ?' } }] });
    }) as typeof fetch;
    const b = new BotBrain({ apiKey: 'test-key-0123456789', model: 'old-a', fallbackModel: 'old-b', guardModel: 'off', fetch: fn });
    const r = await b.reply(PERSONAS[0], [{ r: 'u', c: 'salut' }]);
    assert.equal(r.kind, 'ok');
    assert.ok(calls.includes('qwen/qwen3.8-27b'));
    const r2 = await b.reply(PERSONAS[0], [{ r: 'u', c: 'salut' }, { r: 'b', c: 'yo' }, { r: 'u', c: 'tu fais quoi' }]);
    assert.equal(r2.kind, 'ok');
  });
});
