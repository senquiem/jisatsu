/**
 * Outil de modération en ligne de commande (fonctionne avec les deux déploiements).
 *
 *   Variables : RELAY_ADMIN_URL (ex. http://127.0.0.1:8788 sur le VPS, https://miside-relay.xxx.workers.dev sur Cloudflare)
 *               ADMIN_TOKEN
 *
 *   npm run mod -- stats
 *   npm run mod -- list [--all]
 *   npm run mod -- show <réf>
 *   npm run mod -- resolve <réf> ["note"]
 *   npm run mod -- ban <réf du signalement> [jours=30] [--no-ip] ["raison"]
 *   npm run mod -- ban-id <id> [jours=30] ["raison"]
 *   npm run mod -- bans
 *   npm run mod -- unban <id|ip> <valeur>
 *   npm run mod -- legal-export <du AAAA-MM-JJ> <au AAAA-MM-JJ> > export.json   (réquisition judiciaire)
 */
export {};

const base = (process.env.RELAY_ADMIN_URL ?? 'http://127.0.0.1:8788').replace(/\/+$/, '');
const token = process.env.ADMIN_TOKEN ?? '';
if (!token) {
  console.error('ADMIN_TOKEN manquant. Exemple : ADMIN_TOKEN=xxxx npm run mod -- list');
  process.exit(1);
}

async function call(method: string, path: string, body?: object): Promise<any> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error(`Erreur ${r.status} : ${data.error ?? ''}`);
    process.exit(1);
  }
  return data;
}

const reasons: Record<string, string> = {
  spam: 'spam',
  harassment: 'harcèlement',
  sexual: 'contenu sexuel',
  minor: 'mineur en danger',
  violence: 'violence',
  hate: 'haine',
  illegal: 'contenu illégal',
  impersonation: 'usurpation',
  other: 'autre',
};
const date = (ms: number) => new Date(ms).toLocaleString('fr-FR');
const [cmd, ...args] = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const pos = args.filter((a) => !a.startsWith('--'));

switch (cmd) {
  case 'stats':
    console.log(await call('GET', '/admin/stats'));
    break;
  case 'list': {
    const list = await call('GET', `/admin/reports?status=${flags.has('--all') ? 'all' : 'open'}&limit=200`);
    if (!list.length) console.log('Aucun signalement en attente.');
    for (const r of list)
      console.log(
        `${r.ref}  ${date(r.ts)}  ${(reasons[r.reason] ?? r.reason).padEnd(16)} signalé=${r.reported.slice(0, 12)}…  ${r.wasPeer ? '(était en conversation)' : ''} ${r.evidence ? '[preuves]' : ''} ${r.status === 'resolved' ? '✔ traité' : ''}`,
      );
    break;
  }
  case 'show': {
    const r = await call('GET', `/admin/reports/${pos[0]}`);
    console.log(`Signalement ${r.ref} du ${date(r.ts)}`);
    console.log(`  motif      : ${reasons[r.reason] ?? r.reason}`);
    console.log(`  signalé    : ${r.reported}`);
    console.log(`  signalant  : ${r.reporter}`);
    console.log(`  IP connue  : ${r.reportedIpHash ? 'oui (empreinte, bannissable)' : 'non'}`);
    console.log(`  détails    : ${r.details ?? '—'}`);
    console.log(`  preuves    : ${r.evidence ? JSON.stringify(JSON.parse(r.evidence), null, 2) : '—'}`);
    if (r.status === 'resolved') console.log(`  traité le ${date(r.resolvedTs)} : ${r.note ?? ''}`);
    break;
  }
  case 'resolve':
    await call('POST', `/admin/reports/${pos[0]}/resolve`, { note: pos[1] ?? null });
    console.log('Marqué comme traité.');
    break;
  case 'ban': {
    const res = await call('POST', '/admin/bans', { report: pos[0], days: Number(pos[1]) || 30, ip: !flags.has('--no-ip'), reason: pos[2] ?? 'modération' });
    console.log(`Banni jusqu'au ${res.until} : id ${res.id}${res.ipHash ? ' + IP' : ''} (${res.kicked} connexion(s) coupée(s)).`);
    await call('POST', `/admin/reports/${pos[0]}/resolve`, { note: `banni ${Number(pos[1]) || 30} j` });
    break;
  }
  case 'ban-id': {
    const res = await call('POST', '/admin/bans', { id: pos[0], days: Number(pos[1]) || 30, reason: pos[2] ?? 'modération' });
    console.log(`Banni jusqu'au ${res.until} (${res.kicked} connexion(s) coupée(s)).`);
    break;
  }
  case 'bans':
    for (const b of await call('GET', '/admin/bans')) console.log(`${b.kind.padEnd(3)} ${b.value}  jusqu'au ${date(b.until)}  (${b.reason})`);
    break;
  case 'unban':
    console.log((await call('DELETE', `/admin/bans/${pos[0]}/${pos[1]}`)).ok ? 'Levé.' : 'Introuvable.');
    break;
  case 'legal-export': {
    const from = Date.parse(pos[0]);
    const to = Date.parse(pos[1]) + 86_400_000;
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      console.error('Dates au format AAAA-MM-JJ');
      process.exit(1);
    }
    console.log(JSON.stringify(await call('GET', `/admin/legal?from=${from}&to=${to}`), null, 2));
    break;
  }
  default:
    console.log('Commandes : stats | list [--all] | show <réf> | resolve <réf> [note] | ban <réf> [jours] [--no-ip] [raison] | ban-id <id> [jours] | bans | unban <id|ip> <valeur> | legal-export <du> <au>');
}
