import type { OIDC, RequestLike } from './oidc.js';

/** Closed catalogue of directory groups (AP-09). */
export type GroupKey =
  | 'leitungskreis'
  | 'ag-haus'
  | 'ag-markt'
  | 'ag-strategie'
  | 'ag-gemeinschaft'
  | 'ug-betriebssystem';

export const GROUP_KEYS: readonly GroupKey[];

export interface Member {
  readonly id: string;
  readonly given_name: string;
  readonly family_name: string;
}

export interface Group {
  readonly key: GroupKey;
  readonly label: string;
}

/** Fixed texts only; never provider bodies, URLs, tokens or personal data. */
export class DirectoryError extends Error {
  constructor(message?: string);
}

export class DirectoryRejected extends DirectoryError {
  readonly status: 400 | 401 | 403 | 404;
  constructor(status: 400 | 401 | 403 | 404);
}

export class DirectoryUnavailable extends DirectoryError {
  constructor(message?: string);
}

/**
 * Server-only member directory client (AP-09/AP-10 draft). Requires the OIDC
 * exchange target `directory` (dhw-member-api, directory:read).
 */
export class DirectoryClient {
  constructor(auth: OIDC, options: { origin: string; fetch?: typeof globalThis.fetch });
  members(request: RequestLike, options: { requestId: string }): Promise<readonly Member[]>;
  groups(request: RequestLike, options: { requestId: string }): Promise<readonly Group[]>;
  groupMembers(
    request: RequestLike,
    key: GroupKey,
    options: { requestId: string },
  ): Promise<readonly Member[]>;
}
