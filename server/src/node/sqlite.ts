import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SqlDriver, SqlValue } from '../core/store';

/** Pilote SQL pour node:sqlite (intégré à Node ≥ 22.5, aucune dépendance native à compiler). */
export function openSqlite(path: string): SqlDriver & { close(): void } {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON;');
  const cache = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  return {
    query<T>(sql: string, ...params: SqlValue[]): T[] {
      let st = cache.get(sql);
      if (!st) cache.set(sql, (st = db.prepare(sql)));
      return st.all(...params) as T[];
    },
    script(sql: string) {
      db.exec(sql);
    },
    close() {
      db.close();
    },
  };
}
