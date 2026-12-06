import type { SessionStore } from './oidc.js';

// A node-postgres Pool satisfies this contract; app-kit does not own it.
export interface PostgresPool {
  connect(): Promise<{
    query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
    release(destroy?: boolean): void;
  }>;
}

export function migratePostgres(pool: PostgresPool): Promise<void>;
export interface PostgresSessionStore extends SessionStore {}
export class PostgresSessionStore {
  constructor(pool: PostgresPool);
}
