/**
 * Stockage persistant minimal, en SQL (SQLite) : le même code sert au relais Node
 * (node:sqlite) et au Durable Object Cloudflare (ctx.storage.sql).
 *
 * Ce qui est stocké, et seulement ça :
 *  - offline_queue : enveloppes chiffrées en attente (destinataire, expéditeur, blob opaque) — 30 j max,
 *                    supprimées dès accusé de réception ;
 *  - reports       : signalements (ce que le signalant choisit d'envoyer) — 180 j max ;
 *  - bans          : ids / empreintes d'IP bannis, avec date de fin ;
 *  - avoid         : exclusions de mise en relation entre deux empreintes d'IP (signalement / blocage
 *                    d'un inconnu), symétriques, 24 h.
 * Pas de liste d'amis, pas de présence, pas d'historique de mise en relation, pas de contenu en clair.
 */

export interface SqlDriver {
  /** Requête paramétrée (« ? »), renvoie les lignes. */
  query<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[];
  /** Script sans paramètres (schéma). */
  script(sql: string): void;
}
export type SqlValue = string | number | null;

export interface QueuedRow {
  qid: number;
  sender: string;
  env: string;
  ts: number;
}

export interface ReportInput {
  ref: string;
  ts: number;
  reporter: string;
  reported: string;
  reason: string;
  details: string | null;
  evidence: string | null;
  reportedIpHash: string | null;
  wasPeer: boolean;
}

export interface ReportRow extends ReportInput {
  status: 'open' | 'resolved';
  resolvedTs: number | null;
  note: string | null;
}

export interface BanRow {
  kind: 'id' | 'ip';
  value: string;
  until: number;
  reason: string;
  ts: number;
}

export interface QueueCaps {
  /** Par destinataire. */
  maxCount: number;
  maxBytes: number;
  /** Par couple (expéditeur, destinataire) : un seul expéditeur ne peut pas remplir la file d'un autre. */
  maxPerPair: number;
}

export interface RelayStore {
  queuePut(to: string, sender: string, env: string, ts: number, expires: number, caps: QueueCaps): Promise<'ok' | 'full'>;
  /** Total des octets en file (non expirés compris : c'est l'occupation disque qui compte). */
  queueTotalBytes(): Promise<number>;
  queueTake(to: string, afterQid: number, limit: number, now: number): Promise<QueuedRow[]>;
  queueAck(to: string, qids: number[]): Promise<void>;
  reportAdd(r: ReportInput): Promise<void>;
  reportList(status: 'open' | 'all', limit: number): Promise<ReportRow[]>;
  reportGet(ref: string): Promise<ReportRow | null>;
  reportResolve(ref: string, note: string | null, ts: number): Promise<boolean>;
  banAdd(b: BanRow): Promise<void>;
  banRemove(kind: 'id' | 'ip', value: string): Promise<boolean>;
  banList(now: number): Promise<BanRow[]>;
  isBanned(id: string | null, ipHash: string | null, now: number): Promise<BanRow | null>;
  /** Exclusion symétrique (a, b) jusqu'à `until` ; au plus `capPerIp` exclusions actives par empreinte (les plus anciennes sautent). */
  avoidAdd(a: string, b: string, until: number, now: number, capPerIp: number): Promise<void>;
  avoidList(now: number): Promise<Array<{ a: string; b: string; until: number }>>;
  purge(now: number, reportTtlMs: number): Promise<void>;
  stats(now: number): Promise<{ queued: number; queuedBytes: number; reportsOpen: number; bans: number }>;
}

export const RELAY_SCHEMA = `
CREATE TABLE IF NOT EXISTS offline_queue (
  qid INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient TEXT NOT NULL,
  sender TEXT NOT NULL,
  env TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oq_recipient ON offline_queue(recipient, qid);
CREATE INDEX IF NOT EXISTS oq_expires ON offline_queue(expires);
CREATE INDEX IF NOT EXISTS oq_pair ON offline_queue(recipient, sender);
CREATE TABLE IF NOT EXISTS reports (
  ref TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  reporter TEXT NOT NULL,
  reported TEXT NOT NULL,
  reason TEXT NOT NULL,
  details TEXT,
  evidence TEXT,
  reported_ip_hash TEXT,
  was_peer INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  resolved_ts INTEGER,
  note TEXT
);
CREATE INDEX IF NOT EXISTS reports_ts ON reports(ts);
CREATE TABLE IF NOT EXISTS avoid (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  until INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (a, b)
);
CREATE INDEX IF NOT EXISTS avoid_b ON avoid(b);
CREATE TABLE IF NOT EXISTS bans (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  until INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (kind, value)
);
`;

interface RawReport {
  ref: string;
  ts: number;
  reporter: string;
  reported: string;
  reason: string;
  details: string | null;
  evidence: string | null;
  reported_ip_hash: string | null;
  was_peer: number;
  status: string;
  resolved_ts: number | null;
  note: string | null;
}

const toReport = (r: RawReport): ReportRow => ({
  ref: r.ref,
  ts: Number(r.ts),
  reporter: r.reporter,
  reported: r.reported,
  reason: r.reason,
  details: r.details,
  evidence: r.evidence,
  reportedIpHash: r.reported_ip_hash,
  wasPeer: !!r.was_peer,
  status: r.status === 'resolved' ? 'resolved' : 'open',
  resolvedTs: r.resolved_ts === null ? null : Number(r.resolved_ts),
  note: r.note,
});

export class SqlRelayStore implements RelayStore {
  constructor(private readonly db: SqlDriver) {
    db.script(RELAY_SCHEMA);
  }

  async queuePut(to: string, sender: string, env: string, ts: number, expires: number, caps: QueueCaps): Promise<'ok' | 'full'> {
    const bytes = env.length;
    const [pair] = this.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM offline_queue WHERE recipient = ? AND sender = ? AND expires > ?', to, sender, ts);
    if (Number(pair?.n ?? 0) >= caps.maxPerPair) return 'full';
    const [row] = this.db.query<{ n: number; b: number | null }>('SELECT COUNT(*) AS n, SUM(bytes) AS b FROM offline_queue WHERE recipient = ? AND expires > ?', to, ts);
    if (Number(row?.n ?? 0) >= caps.maxCount || Number(row?.b ?? 0) + bytes > caps.maxBytes) return 'full';
    this.db.query('INSERT INTO offline_queue (recipient, sender, env, bytes, ts, expires) VALUES (?, ?, ?, ?, ?, ?)', to, sender, env, bytes, ts, expires);
    return 'ok';
  }

  async queueTotalBytes(): Promise<number> {
    const [q] = this.db.query<{ b: number | null }>('SELECT SUM(bytes) AS b FROM offline_queue');
    return Number(q?.b ?? 0);
  }

  async queueTake(to: string, afterQid: number, limit: number, now: number): Promise<QueuedRow[]> {
    return this.db
      .query<QueuedRow>('SELECT qid, sender, env, ts FROM offline_queue WHERE recipient = ? AND qid > ? AND expires > ? ORDER BY qid LIMIT ?', to, afterQid, now, limit)
      .map((r) => ({ qid: Number(r.qid), sender: r.sender, env: r.env, ts: Number(r.ts) }));
  }

  async queueAck(to: string, qids: number[]): Promise<void> {
    for (const q of qids) this.db.query('DELETE FROM offline_queue WHERE recipient = ? AND qid = ?', to, q);
  }

  async reportAdd(r: ReportInput): Promise<void> {
    this.db.query(
      'INSERT INTO reports (ref, ts, reporter, reported, reason, details, evidence, reported_ip_hash, was_peer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      r.ref,
      r.ts,
      r.reporter,
      r.reported,
      r.reason,
      r.details,
      r.evidence,
      r.reportedIpHash,
      r.wasPeer ? 1 : 0,
    );
  }

  async reportList(status: 'open' | 'all', limit: number): Promise<ReportRow[]> {
    const rows =
      status === 'open'
        ? this.db.query<RawReport>("SELECT * FROM reports WHERE status = 'open' ORDER BY ts DESC LIMIT ?", limit)
        : this.db.query<RawReport>('SELECT * FROM reports ORDER BY ts DESC LIMIT ?', limit);
    return rows.map(toReport);
  }

  async reportGet(ref: string): Promise<ReportRow | null> {
    const [r] = this.db.query<RawReport>('SELECT * FROM reports WHERE ref = ?', ref);
    return r ? toReport(r) : null;
  }

  async reportResolve(ref: string, note: string | null, ts: number): Promise<boolean> {
    const before = await this.reportGet(ref);
    if (!before) return false;
    this.db.query("UPDATE reports SET status = 'resolved', resolved_ts = ?, note = ? WHERE ref = ?", ts, note, ref);
    return true;
  }

  async banAdd(b: BanRow): Promise<void> {
    this.db.query('INSERT OR REPLACE INTO bans (kind, value, until, reason, ts) VALUES (?, ?, ?, ?, ?)', b.kind, b.value, b.until, b.reason, b.ts);
  }

  async banRemove(kind: 'id' | 'ip', value: string): Promise<boolean> {
    const had = this.db.query('SELECT 1 AS x FROM bans WHERE kind = ? AND value = ?', kind, value).length > 0;
    this.db.query('DELETE FROM bans WHERE kind = ? AND value = ?', kind, value);
    return had;
  }

  async banList(now: number): Promise<BanRow[]> {
    return this.db.query<BanRow>('SELECT kind, value, until, reason, ts FROM bans WHERE until > ? ORDER BY ts DESC', now).map((b) => ({ ...b, until: Number(b.until), ts: Number(b.ts) }));
  }

  async isBanned(id: string | null, ipHash: string | null, now: number): Promise<BanRow | null> {
    const [b] = this.db.query<BanRow>(
      "SELECT kind, value, until, reason, ts FROM bans WHERE until > ? AND ((kind = 'id' AND value = ?) OR (kind = 'ip' AND value = ?)) LIMIT 1",
      now,
      id ?? '',
      ipHash ?? '',
    );
    return b ?? null;
  }

  async avoidAdd(a: string, b: string, until: number, now: number, capPerIp: number): Promise<void> {
    const [x, y] = a < b ? [a, b] : [b, a];
    this.db.query('INSERT OR REPLACE INTO avoid (a, b, until, ts) VALUES (?, ?, ?, ?)', x, y, until, now);
    for (const ip of [x, y]) {
      this.db.query('DELETE FROM avoid WHERE (a = ? OR b = ?) AND until <= ?', ip, ip, now);
      const [r] = this.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM avoid WHERE a = ? OR b = ?', ip, ip);
      const extra = Number(r?.n ?? 0) - capPerIp;
      if (extra > 0) this.db.query('DELETE FROM avoid WHERE rowid IN (SELECT rowid FROM avoid WHERE a = ? OR b = ? ORDER BY ts ASC, rowid ASC LIMIT ?)', ip, ip, extra);
    }
  }

  async avoidList(now: number): Promise<Array<{ a: string; b: string; until: number }>> {
    return this.db.query<{ a: string; b: string; until: number }>('SELECT a, b, until FROM avoid WHERE until > ?', now).map((r) => ({ a: r.a, b: r.b, until: Number(r.until) }));
  }

  async purge(now: number, reportTtlMs: number): Promise<void> {
    this.db.query('DELETE FROM avoid WHERE until <= ?', now);
    this.db.query('DELETE FROM offline_queue WHERE expires <= ?', now);
    this.db.query('DELETE FROM reports WHERE ts <= ?', now - reportTtlMs);
    this.db.query('DELETE FROM bans WHERE until <= ?', now);
  }

  async stats(now: number): Promise<{ queued: number; queuedBytes: number; reportsOpen: number; bans: number }> {
    const [q] = this.db.query<{ n: number; b: number | null }>('SELECT COUNT(*) AS n, SUM(bytes) AS b FROM offline_queue');
    const [r] = this.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'");
    const [b] = this.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM bans WHERE until > ?', now);
    return { queued: Number(q?.n ?? 0), queuedBytes: Number(q?.b ?? 0), reportsOpen: Number(r?.n ?? 0), bans: Number(b?.n ?? 0) };
  }
}
