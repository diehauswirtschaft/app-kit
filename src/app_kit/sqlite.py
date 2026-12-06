"""AP-01 SQLite store for workers on one host. Run migration separately."""

import argparse
import asyncio
import sqlite3
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import TypeVar

from .session_store import LoginState, Session

_T = TypeVar("_T")
_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS kit_login_states_v1 (scope TEXT NOT NULL, id TEXT NOT NULL, "
    "expires REAL NOT NULL, payload BLOB NOT NULL, PRIMARY KEY (scope, id))",
    "CREATE TABLE IF NOT EXISTS kit_sessions_v1 (scope TEXT NOT NULL, id TEXT NOT NULL, "
    "expires REAL NOT NULL, absolute REAL NOT NULL, revision INTEGER NOT NULL, "
    "payload BLOB NOT NULL, PRIMARY KEY (scope, id))",
)


def migrate(path: str | Path) -> None:
    # AP-01: create only in an explicit migration. Runtime opens an existing file.
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        for statement in _SCHEMA:
            db.execute(statement)


class SQLiteSessionStore:
    def __init__(self, path: str | Path):
        self._uri = Path(path).resolve().as_uri() + "?mode=rw"

    async def _run(self, operation: Callable[[sqlite3.Connection], _T], *, write=True) -> _T:
        def run() -> _T:
            try:
                with closing(sqlite3.connect(self._uri, uri=True)) as db, db:
                    if write:
                        # AP-01: serialize admission before counting, even across processes.
                        db.execute("BEGIN IMMEDIATE")
                    return operation(db)
            except sqlite3.Error:
                raise RuntimeError("Session storage unavailable") from None

        return await asyncio.to_thread(run)

    async def _admit(self, scope, key, record, *, now, limit):
        def operation(db):
            session = isinstance(record, Session)
            table = "kit_sessions_v1" if session else "kit_login_states_v1"
            expired = "expires <= ? OR absolute <= ?" if session else "expires <= ?"
            db.execute(f"DELETE FROM {table} WHERE {expired}", (now, now) if session else (now,))
            if db.execute(f"SELECT count(*) FROM {table} WHERE scope = ?", (scope,)).fetchone()[0] >= limit:
                return False
            if session:
                db.execute(
                    "INSERT INTO kit_sessions_v1 (scope,id,expires,absolute,revision,payload) "
                    "VALUES (?,?,?,?,?,?)",
                    (scope, key, record.expires, record.absolute, record.revision, record.payload),
                )
            else:
                db.execute(
                    "INSERT INTO kit_login_states_v1 (scope,id,expires,payload) VALUES (?,?,?,?)",
                    (scope, key, record.expires, record.payload),
                )
            return True

        return await self._run(operation)

    async def put_login(self, scope, key, state, *, now, limit):
        return await self._admit(scope, key, state, now=now, limit=limit)

    async def consume_login(self, scope, key):
        row = await self._run(lambda db: db.execute(
            "DELETE FROM kit_login_states_v1 WHERE scope = ? AND id = ? RETURNING expires,payload",
            (scope, key),
        ).fetchone())
        return LoginState(*row) if row is not None else None

    async def put_session(self, scope, key, session, *, now, limit):
        return await self._admit(scope, key, session, now=now, limit=limit)

    async def get_session(self, scope, key):
        row = await self._run(lambda db: db.execute(
            "SELECT expires,absolute,revision,payload FROM kit_sessions_v1 WHERE scope = ? AND id = ?",
            (scope, key),
        ).fetchone(), write=False)
        return Session(*row) if row is not None else None

    async def replace_session(self, scope, key, expected_revision, session):
        # AP-01: never upsert. Logout during refresh wins over finalization.
        return await self._run(lambda db: db.execute(
            "UPDATE kit_sessions_v1 SET expires=?,absolute=?,revision=?,payload=? "
            "WHERE scope=? AND id=? AND revision=?",
            (session.expires, session.absolute, session.revision, session.payload,
             scope, key, expected_revision),
        ).rowcount == 1)

    async def delete_session(self, scope, key, *, expected_revision=None):
        sql = "DELETE FROM kit_sessions_v1 WHERE scope=? AND id=?"
        args = (scope, key)
        if expected_revision is not None:
            sql += " AND revision=?"
            args += (expected_revision,)
        await self._run(lambda db: db.execute(sql, args))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Migrate the app-kit SQLite session store")
    parser.add_argument("path")
    migrate(parser.parse_args().path)
