/**
 * Déchiffre un export du journal légal (sur réquisition judiciaire uniquement).
 *   LEGAL_PRIVATE_KEY=xxxx npm run legal:decrypt -- export.json [filtre-ip-ou-id]
 */
import { readFileSync } from 'node:fs';
import { openLegal, type LegalRow } from '../src/core/legal';

const key = process.env.LEGAL_PRIVATE_KEY ?? '';
const file = process.argv[2];
const filter = process.argv[3] ?? '';
if (!key || !file) {
  console.error('Usage : LEGAL_PRIVATE_KEY=... npm run legal:decrypt -- export.json [filtre]');
  process.exit(1);
}
const rows = JSON.parse(readFileSync(file, 'utf8')) as LegalRow[];
console.log('date_utc;evenement;id_connexion;ip;port;identifiant;type');
for (const r of rows) {
  const d = JSON.parse(await openLegal(key, r.data)) as { ip: string; port: number | null; subject: string | null; kind: string | null };
  const line = `${new Date(r.ts).toISOString()};${r.ev};${r.conn_id};${d.ip};${d.port ?? ''};${d.subject ?? ''};${d.kind ?? ''}`;
  if (!filter || line.includes(filter)) console.log(line);
}
