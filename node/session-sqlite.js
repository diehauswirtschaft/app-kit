import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { schema, SqlSessionStore } from './session-sql.js';

function transaction(db, work) {
  // AP-01: acquire the writer lock before checking capacity. Do not yield
  // the JS event loop while holding it, even with multiple local stores.
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function useDatabase(path, work) {
  try {
    const db = new DatabaseSync(path, { timeout: 250 });
    try {
      return work(db);
    } finally {
      db.close();
    }
  } catch {
    // AP-01: never expose driver diagnostics or treat storage failure as a miss.
    throw new Error('Session storage unavailable');
  }
}

export function migrateSQLite(path) {
  useDatabase(resolve(path), (db) => transaction(db, () => {
    for (const statement of schema({ timestamp: 'REAL', blob: 'BLOB' })) db.exec(statement);
  }));
}

export class SQLiteSessionStore extends SqlSessionStore {
  constructor(path) {
    const uri = pathToFileURL(resolve(path));
    uri.searchParams.set('mode', 'rw'); // AP-01: no implicit file or schema creation.
    const open = (work) => useDatabase(uri.href, work);
    const query = (db, sql, args) => ({ rows: db.prepare(sql).all(...args) });
    super(
      async (sql, args) => open((db) => query(db, sql, args)),
      async (_table, commands) => open((db) => transaction(db, () => {
        let step = commands.next();
        while (!step.done) step = commands.next(query(db, ...step.value));
        return step.value;
      })),
    );
  }
}
