import type { SessionStore } from './oidc.js';

export function migrateSQLite(path: string): void;
export interface SQLiteSessionStore extends SessionStore {}
export class SQLiteSessionStore {
  constructor(path: string);
}
