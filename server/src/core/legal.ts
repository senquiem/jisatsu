/**
 * Journal légal des connexions — LCEN art. 6 + décret n° 2021-1362 du 20 octobre 2021.
 *
 * On conserve UNIQUEMENT les données techniques d'identification de la connexion :
 *   date/heure (début : 'open'/'auth', fin : 'close'), identifiant de connexion (aléatoire),
 *   adresse IP source, port source, identifiant pseudonyme attribué (empreinte de clé), type de connexion.
 * JAMAIS : contenu, destinataires, amis, mises en relation, présence.
 *
 * - Stockage séparé (autre base / autre Durable Object), en ajout seul : des déclencheurs SQL
 *   interdisent toute modification, et toute suppression d'une ligne de moins d'un an.
 * - Purge automatique après 365 jours.
 * - Chiffrement à la ligne (recommandé) : si LEGAL_LOG_PUBLIC_KEY est défini, IP/port/id sont
 *   chiffrés (ECDH P-256 éphémère + HKDF-SHA256 + AES-256-GCM) pour une clé dont la partie
 *   privée reste HORS du serveur (chez le responsable, sur papier / clé USB). Le serveur ne peut
 *   donc pas relire son propre journal ; on ne déchiffre que sur réquisition judiciaire.
 */
import { b64, unb64 } from './crypto';
import type { SqlDriver } from './store';

export const LEGAL_RETENTION_MS = 365 * 24 * 3600 * 1000;

export interface LegalEvent {
  ts: number;
  ev: 'open' | 'auth' | 'close';
  connId: string;
  ip: string;
  port: number | null;
  /** Identifiant pseudonyme (empreinte de clé) — seulement après authentification. */
  subject?: string;
  kind?: string;
}

export interface LegalSink {
  append(e: LegalEvent): Promise<void> | void;
}

export interface LegalRow {
  seq: number;
  ts: number;
  ev: string;
  conn_id: string;
  /** JSON {ip, port, subject, kind} — chiffré (préfixe "enc1:") si une clé publique est configurée. */
  data: string;
}

const subtle = (): SubtleCrypto => crypto.subtle;
/** `public` (WebCrypto) — certains typages l'appellent autrement ; l'exécution attend bien `public`. */
const ecdh = (pub: CryptoKey) => ({ name: 'ECDH', public: pub }) as never;
const INFO = new TextEncoder().encode('miside-legal-log-v1');

async function deriveAes(shared: ArrayBuffer, salt: Uint8Array<ArrayBuffer>, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const ikm = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: INFO }, ikm, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

/** Paire de clés pour le journal : publique (raw b64, à mettre sur le serveur) / privée (pkcs8 b64, à garder hors ligne). */
export async function generateLegalKeyPair(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  return {
    publicKey: b64((await subtle().exportKey('raw', pair.publicKey)) as ArrayBuffer),
    privateKey: b64((await subtle().exportKey('pkcs8', pair.privateKey)) as ArrayBuffer),
  };
}

export async function sealForLegal(publicKeyB64: string, plaintext: string): Promise<string> {
  const pub = await subtle().importKey('raw', unb64(publicKeyB64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const eph = (await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const epk = new Uint8Array((await subtle().exportKey('raw', eph.publicKey)) as ArrayBuffer);
  const shared = await subtle().deriveBits(ecdh(pub), eph.privateKey, 256);
  const key = await deriveAes(shared, epk, 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext)));
  const out = new Uint8Array(65 + 12 + ct.length);
  out.set(epk, 0);
  out.set(iv, 65);
  out.set(ct, 77);
  return `enc1:${b64(out)}`;
}

export async function openLegal(privateKeyB64: string, sealed: string): Promise<string> {
  if (!sealed.startsWith('enc1:')) return sealed;
  const raw = unb64(sealed.slice(5));
  const priv = await subtle().importKey('pkcs8', unb64(privateKeyB64), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const epkBytes = raw.slice(0, 65);
  const epk = await subtle().importKey('raw', epkBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle().deriveBits(ecdh(epk), priv, 256);
  const key = await deriveAes(shared, epkBytes, 'decrypt');
  const pt = await subtle().decrypt({ name: 'AES-GCM', iv: raw.slice(65, 77) }, key, raw.slice(77));
  return new TextDecoder().decode(pt);
}

export const legalSchema = (retentionMs = LEGAL_RETENTION_MS): string => `
CREATE TABLE IF NOT EXISTS connection_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  ev TEXT NOT NULL,
  conn_id TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cl_ts ON connection_log(ts);
CREATE TRIGGER IF NOT EXISTS cl_no_update BEFORE UPDATE ON connection_log
BEGIN SELECT RAISE(ABORT, 'journal legal : ajout seul'); END;
CREATE TRIGGER IF NOT EXISTS cl_no_early_delete BEFORE DELETE ON connection_log
WHEN old.ts > (CAST(strftime('%s','now') AS INTEGER) * 1000 - ${Math.floor(retentionMs)})
BEGIN SELECT RAISE(ABORT, 'journal legal : conservation 1 an'); END;
`;

/** Journal légal sur SQLite (fichier / Durable Object distinct de la base du relais). */
export class SqlLegalStore implements LegalSink {
  constructor(
    private readonly db: SqlDriver,
    private readonly publicKey: string | null,
    private readonly retentionMs = LEGAL_RETENTION_MS,
  ) {
    db.script(legalSchema(retentionMs));
  }

  async append(e: LegalEvent): Promise<void> {
    const plain = JSON.stringify({ ip: e.ip, port: e.port, subject: e.subject ?? null, kind: e.kind ?? null });
    const data = this.publicKey ? await sealForLegal(this.publicKey, plain) : plain;
    this.db.query('INSERT INTO connection_log (ts, ev, conn_id, data) VALUES (?, ?, ?, ?)', e.ts, e.ev, e.connId, data);
  }

  export(from: number, to: number, limit = 100_000): LegalRow[] {
    return this.db.query<LegalRow>('SELECT seq, ts, ev, conn_id, data FROM connection_log WHERE ts >= ? AND ts < ? ORDER BY seq LIMIT ?', from, to, limit);
  }

  purge(now: number): number {
    const cutoff = now - this.retentionMs - 60_000;
    const [r] = this.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM connection_log WHERE ts <= ?', cutoff);
    this.db.query('DELETE FROM connection_log WHERE ts <= ?', cutoff);
    return Number(r?.n ?? 0);
  }
}
