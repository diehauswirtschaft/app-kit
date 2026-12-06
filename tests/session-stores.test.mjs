import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { migratePostgres, PostgresSessionStore } from '../node/session-postgres.js';
import { migrateSQLite, SQLiteSessionStore } from '../node/session-sqlite.js';

const payload = new Uint8Array([0, 255]);
const state = { expires: 10, payload };
const session = { ...state, absolute: 8, revision: 0 };
const options = { now: 0, limit: 1 };

async function contract(first, second) {
  const admitted = await Promise.all([
    first.putLogin('a', 'one', state, options), second.putLogin('a', 'two', state, options),
  ]);
  assert.equal(admitted.filter(Boolean).length, 1);
  const key = admitted[0] ? 'one' : 'two';
  assert.equal(await first.consumeLogin('b', key), null);
  const results = await Promise.all([first.consumeLogin('a', key), second.consumeLogin('a', key)]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.deepEqual([...results.find(Boolean).payload], [...payload]);
  assert.ok(await first.putLogin('a', 'stale', state, options));
  assert.ok(await second.putLogin('a', 'fresh', { ...state, expires: 15 }, { ...options, now: 10 }));
  assert.equal(await first.consumeLogin('a', 'stale'), null);

  const sessions = await Promise.all([
    first.putSession('a', 's1', session, options), second.putSession('a', 's2', session, options),
  ]);
  assert.equal(sessions.filter(Boolean).length, 1);
  const sid = sessions[0] ? 's1' : 's2';
  assert.ok(await second.putSession('b', sid, session, options));
  const claim = { ...session, revision: -1, payload: new Uint8Array() };
  const claims = await Promise.all([
    first.replaceSession('a', sid, 0, claim), second.replaceSession('a', sid, 0, claim),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(await first.putSession('a', 'full', session, options), false);
  await first.deleteSession('a', sid, { expectedRevision: 0 });
  assert.equal((await second.getSession('a', sid)).revision, -1);
  await first.deleteSession('a', sid);
  assert.equal(await second.replaceSession('a', sid, -1, { ...session, revision: 1 }), false);
  assert.equal(await first.getSession('a', sid), null);
  assert.equal((await first.getSession('b', sid)).revision, 0);
  assert.ok(await first.putSession('b', 'new', { ...session, absolute: 15 }, { ...options, now: 8 }));
  assert.equal(await second.getSession('b', sid), null);
}

test('SQLite contract across separate connections, with explicit migration', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'app-kit-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'sessions ?#.sqlite3');
  const store = new SQLiteSessionStore(path);
  await assert.rejects(() => store.getSession('a', 'missing'), { message: 'Session storage unavailable' });
  await assert.rejects(() => access(path), { code: 'ENOENT' });
  migrateSQLite(path);
  migrateSQLite(path);
  await contract(store, new SQLiteSessionStore(path));
});

const databaseUrl = process.env.APP_KIT_TEST_DATABASE_URL;
test('PostgreSQL contract across separate pools', { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl.replace(/^postgresql\+psycopg:/, 'postgresql:'));
  // Match the isolated loopback test target used by the Python test harness.
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.username, 'pilot');
  assert.equal(url.pathname, '/pilot');
  assert.equal(url.search + url.hash, '');
  const connectionString = url.href;
  const schema = 'kit_node_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    const config = { connectionString, options: `-c search_path=${schema} -c statement_timeout=5000` };
    const first = new pg.Pool(config);
    const second = new pg.Pool(config);
    try {
      await assert.rejects(() => new PostgresSessionStore(first).getSession('a', 'missing'), {
        message: 'Session storage unavailable',
      });
      await migratePostgres(first);
      await migratePostgres(second);
      await contract(new PostgresSessionStore(first), new PostgresSessionStore(second));
    } finally {
      await Promise.all([first.end(), second.end()]);
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  } finally {
    await admin.end();
  }
});
