import { schema, SqlSessionStore } from './session-sql.js';

function queryWith(client) {
  return (sql, args) => {
    // Only adapter-controlled SQL reaches here. Values are bound separately.
    let index = 0;
    return client.query(sql.replaceAll('?', () => `$${++index}`), args);
  };
}

async function useClient(pool, work, transaction = false) {
  let client;
  let discard = false;
  try {
    client = await pool.connect();
    if (!transaction) return await work(queryWith(client));
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      const result = await work(queryWith(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    }
  } catch {
    // AP-01: no driver details (which can include connection or row data).
    throw new Error('Session storage unavailable');
  } finally {
    client?.release(discard);
  }
}

export function migratePostgres(pool) {
  return useClient(pool, async (query) => {
    for (const statement of schema({ timestamp: 'DOUBLE PRECISION', blob: 'BYTEA' })) {
      await query(statement);
    }
  }, true);
}

export class PostgresSessionStore extends SqlSessionStore {
  constructor(pool) {
    super(
      (sql, args) => useClient(pool, (query) => query(sql, args)),
      (table, commands) => useClient(pool, async (query) => {
        // Same lock discipline as the Python adapter: lock before any writes.
        await query(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`);
        let step = commands.next();
        while (!step.done) step = commands.next(await query(...step.value));
        return step.value;
      }, true),
    );
  }
}
