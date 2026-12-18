import type { JWTVerifyGetKey } from 'jose';

export const TARGET_EXPIRY_RESERVE_SECONDS: 60;

export interface ExchangePolicy {
  readonly audience: string;
  readonly scopes: readonly [string];
  readonly extraAudiences: readonly 'account'[];
  readonly maxLifetimeSeconds: number;
}

export interface TargetToken {
  accessToken: string;
  /** Epoch milliseconds, before subtracting the 60-second reserve. */
  expiresAt: number;
}

/** Server-only primitive for backends owning their own session lifecycle. */
export function createTargetExchange<T extends string>(
  settings: { issuer: string; clientId: string; clientSecret: string; audience?: string },
  dependencies: {
    targets: Readonly<Record<T, ExchangePolicy>>;
    discover: () => Promise<{ token_endpoint: string }>;
    keys: JWTVerifyGetKey;
    fetcher?: typeof globalThis.fetch;
    /** Epoch milliseconds. */
    now?: () => number;
  },
): (
  target: T,
  subjectToken: string,
  subject: string,
  ensureActive?: () => void | Promise<void>,
) => Promise<TargetToken>;
