// AP-01: every statement is scoped, and only the adapter selects SQL identifiers.
const LOGIN = 'kit_login_states_v1';
const SESSION = 'kit_sessions_v1';

export function schema({ timestamp, blob }) {
  return [
    `CREATE TABLE IF NOT EXISTS ${LOGIN} (scope TEXT NOT NULL, id TEXT NOT NULL,
      expires ${timestamp} NOT NULL, payload ${blob} NOT NULL, PRIMARY KEY (scope, id))`,
    `CREATE TABLE IF NOT EXISTS ${SESSION} (scope TEXT NOT NULL, id TEXT NOT NULL,
      expires ${timestamp} NOT NULL, absolute ${timestamp} NOT NULL,
      revision INTEGER NOT NULL, payload ${blob} NOT NULL, PRIMARY KEY (scope, id))`,
  ];
}

export class SqlSessionStore {
  #execute;
  #write;

  constructor(execute, write) {
    this.#execute = execute;
    this.#write = write;
  }

  #admit(table, scope, key, record, { now, limit }) {
    // AP-01: the adapter acquires a write lock before pruning and counting.
    return this.#write(table, (function* () {
      const session = table === SESSION;
      yield [`DELETE FROM ${table} WHERE expires <= ?${session ? ' OR absolute <= ?' : ''}`,
        session ? [now, now] : [now]];
      const { rows: [count] } = yield [`SELECT count(*) AS total FROM ${table} WHERE scope = ?`, [scope]];
      if (Number(count.total) >= limit) return false;
      if (session) {
        yield [`INSERT INTO ${SESSION} (scope,id,expires,absolute,revision,payload) VALUES (?,?,?,?,?,?)`,
          [scope, key, record.expires, record.absolute, record.revision, record.payload]];
      } else {
        yield [`INSERT INTO ${LOGIN} (scope,id,expires,payload) VALUES (?,?,?,?)`,
          [scope, key, record.expires, record.payload]];
      }
      return true;
    })());
  }

  putLogin(scope, key, state, options) {
    return this.#admit(LOGIN, scope, key, state, options);
  }

  async consumeLogin(scope, key) {
    const { rows } = await this.#execute(
      `DELETE FROM ${LOGIN} WHERE scope=? AND id=? RETURNING expires,payload`, [scope, key]);
    return rows[0] ?? null;
  }

  putSession(scope, key, session, options) {
    return this.#admit(SESSION, scope, key, session, options);
  }

  async getSession(scope, key) {
    const { rows } = await this.#execute(
      `SELECT expires,absolute,revision,payload FROM ${SESSION} WHERE scope=? AND id=?`, [scope, key]);
    return rows[0] ?? null;
  }

  async replaceSession(scope, key, expectedRevision, session) {
    // AP-01: never upsert. Logout during refresh wins over finalization.
    const { rows } = await this.#execute(
      `UPDATE ${SESSION} SET expires=?,absolute=?,revision=?,payload=?
       WHERE scope=? AND id=? AND revision=? RETURNING id`,
      [session.expires, session.absolute, session.revision, session.payload, scope, key, expectedRevision]);
    return rows.length === 1;
  }

  async deleteSession(scope, key, { expectedRevision } = {}) {
    const args = [scope, key];
    if (expectedRevision !== undefined) args.push(expectedRevision);
    await this.#execute(`DELETE FROM ${SESSION} WHERE scope=? AND id=?${args.length === 3 ? ' AND revision=?' : ''}`, args);
  }
}
