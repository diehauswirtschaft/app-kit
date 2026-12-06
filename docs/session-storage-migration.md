# AP-01: Session storage is owned by the consuming app

## New consumers

Pass a consumer implementation of `app_kit.session_store.SessionStore` as
`OIDC(settings, store=store)`. The base package installs no database driver or
ORM, and does not supply a default store. An app that already owns its OIDC
flow (like Meeting) need not adopt `OIDC` to use the header or avatar helper.

The core owns encryption, cookie binding, expiry policy and OIDC validation.
The adapter stores opaque ciphertext and must implement the contract across
all workers that share the app's sessions:

- Admit under a per-scope capacity limit without evicting live entries. Prune
  expired records; a session is expired at the earlier of its two deadlines.
- Consume login state atomically before contacting the provider.
- Compare-and-replace an existing session by scoped key and exact revision.
  Commit a negative revision with an empty payload **before** calling the
  provider; only the winning request can use the old rotating token. Other
  requests wait briefly, then fail closed. Never roll back or reclaim a pending
  revision after a worker dies: the record expires and the user can sign in
  again. Finalization may only replace that exact revision, never insert.
- Delete for logout regardless of revision. Conditional deletes on failed
  validation must not remove a newer revision.

The test-only memory implementation is not a production backend. Run the
contract tests against the app's real adapter and exercise parallel workers
before deploying.

## Supplied adapters

Apps own the database, connection settings and schema rollout. All adapters store
opaque records, never read or write tokens directly, and do not run startup DDL.
Do not share a session database or key between different apps or language stacks.
Run migrations with a separate deployment step; keep the database private.

| Database | Python | Node |
| --- | --- | --- |
| SQLite | `app_kit.sqlite.SQLiteSessionStore(path)` | `new SQLiteSessionStore(path)` from `@diehauswirtschaft/app-kit/session-sqlite` |
| PostgreSQL | `app_kit.postgres.PostgresSessionStore(engine)` (extra `postgres`) | `new PostgresSessionStore(pool)` from `@diehauswirtschaft/app-kit/session-postgres` (consumer supplies a `pg.Pool`) |

- **SQLite:** run `python -m app_kit.sqlite PATH` or call Node's `migrateSQLite(path)` in a separate process. Use a private, persistent local directory on one host. Never put the file on a network filesystem. SQLite serializes writes; Node uses synchronous SQLite with a short lock timeout, so choose PostgreSQL for high concurrency or multiple hosts. Requires SQLite 3.35+ in Python and Node 24 for the Node adapter.
- **PostgreSQL:** in a one-shot command, call `await app_kit.postgres.migrate(engine)` or `await migratePostgres(pool)`. The app closes its engine or pool. Provide a trusted database and a dedicated DB/schema for the app. Use a migration identity for DDL and a runtime identity with only the required data access. Node creates versioned tables; it is not a migration from the Python pilot store.

All backends support the same storage operations. They do not have a cross-stack session format; replacing the stack or store can require a new login.

## Existing PostgreSQL pilots

Install the `postgres` extra. `OIDC(settings, engine)` and `metadata`,
`states`, `sessions` imports from `app_kit.auth` still work. New adapter users
can instead construct `PostgresSessionStore(engine)` from `app_kit.postgres`.
The schema, existing ready sessions, encryption and cookies are unchanged. No
new database service or storage migration is needed. Use the normal PostgreSQL
`READ COMMITTED` isolation for the adapter. Keep schema administration out of
runtime processes.

Do not mix old and new auth workers against a shared store during rollout or
rollback: the old implementation does not recognize pending claim revisions.
Stop and drain all workers before switching versions. Before returning to old
code, discard pending rows (negative revisions) in the app's maintenance step.
No consumer rollout is part of this change.

Keep verified `picture` server-side. Apps expose their own session-checked image
route and pass only that local path to the shell; no cross-app cookie or token.
Keep HTTP client request logging disabled for image URLs.
