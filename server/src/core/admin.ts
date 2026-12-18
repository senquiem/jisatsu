/**
 * API d'administration / modération (HTTP, jeton Bearer). Utilisée par scripts/mod.ts.
 *  - Node : écoute UNIQUEMENT sur 127.0.0.1 (accès par SSH / docker compose exec).
 *  - Cloudflare : route /admin/* du Worker, protégée par le secret ADMIN_TOKEN.
 *
 *  GET    /admin/stats
 *  GET    /admin/reports?status=open|all&limit=50
 *  GET    /admin/reports/:ref
 *  POST   /admin/reports/:ref/resolve        {note?}
 *  GET    /admin/bans
 *  POST   /admin/bans                        {id? | report?, days, ip?: bool, reason}
 *  DELETE /admin/bans/:kind/:value
 *  GET    /admin/legal?from=<ms>&to=<ms>     (réquisition judiciaire : lignes chiffrées)
 */
import { ID_RULE, safeEqual } from './crypto';
import type { LegalRow } from './legal';
import type { RelayStore } from './store';

export interface AdminDeps {
  token: string;
  store: RelayStore;
  now?: () => number;
  kick: (id: string | null, ipHash: string | null) => Promise<number> | number;
  liveStats: () => Promise<object> | object;
  legalExport?: (from: number, to: number) => Promise<LegalRow[]> | LegalRow[];
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

export function createAdminHandler(deps: AdminDeps): (req: Request) => Promise<Response> {
  const now = deps.now ?? Date.now;
  let failures: number[] = [];
  return async (req) => {
    if (!deps.token || deps.token.length < 24) return json({ error: 'ADMIN_TOKEN non configuré (≥ 24 caractères)' }, 503);
    const t = now();
    failures = failures.filter((x) => t - x < 60_000);
    if (failures.length > 20) return json({ error: 'trop de tentatives' }, 429);
    const auth = req.headers.get('authorization') ?? '';
    if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7), deps.token)) {
      failures.push(t);
      return json({ error: 'non autorisé' }, 401);
    }
    const url = new URL(req.url);
    const parts = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean); // ['admin', …]
    const [, section, a, b] = parts;
    const body = async (): Promise<Record<string, unknown>> => {
      try {
        const v = (await req.json()) as unknown;
        return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    };

    try {
      if (section === 'stats' && req.method === 'GET') return json({ ...(await deps.liveStats()), ...(await deps.store.stats(t)) });

      if (section === 'reports') {
        if (req.method === 'GET' && !a) {
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 50));
          return json(await deps.store.reportList(url.searchParams.get('status') === 'all' ? 'all' : 'open', limit));
        }
        if (req.method === 'GET' && a) {
          const r = await deps.store.reportGet(a);
          return r ? json(r) : json({ error: 'introuvable' }, 404);
        }
        if (req.method === 'POST' && a && b === 'resolve') {
          const note = (await body()).note;
          const ok = await deps.store.reportResolve(a, typeof note === 'string' ? note.slice(0, 500) : null, t);
          return ok ? json({ ok: true }) : json({ error: 'introuvable' }, 404);
        }
      }

      if (section === 'bans') {
        if (req.method === 'GET') return json(await deps.store.banList(t));
        if (req.method === 'POST') {
          const p = await body();
          let id = typeof p.id === 'string' && ID_RULE.test(p.id) ? p.id : null;
          let ipHash: string | null = null;
          if (typeof p.report === 'string') {
            const r = await deps.store.reportGet(p.report);
            if (!r) return json({ error: 'signalement introuvable' }, 404);
            id = r.reported;
            ipHash = r.reportedIpHash;
          }
          if (!id) return json({ error: 'id ou report requis' }, 400);
          const days = Math.min(3650, Math.max(1, Number(p.days) || 30));
          const reason = typeof p.reason === 'string' ? p.reason.slice(0, 200) : 'modération';
          const until = t + days * 86_400_000;
          await deps.store.banAdd({ kind: 'id', value: id, until, reason, ts: t });
          const withIp = p.ip === true && !!ipHash;
          if (withIp) await deps.store.banAdd({ kind: 'ip', value: ipHash as string, until, reason, ts: t });
          const kicked = await deps.kick(id, withIp ? ipHash : null);
          return json({ ok: true, id, ipHash: withIp ? ipHash : null, until: new Date(until).toISOString(), kicked });
        }
        if (req.method === 'DELETE' && (a === 'id' || a === 'ip') && b) return json({ ok: await deps.store.banRemove(a, b) });
      }

      if (section === 'legal' && req.method === 'GET' && deps.legalExport) {
        const from = Number(url.searchParams.get('from')) || 0;
        const to = Number(url.searchParams.get('to')) || t + 1;
        return json(await deps.legalExport(from, to));
      }
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
    return json({ error: 'route inconnue' }, 404);
  };
}
