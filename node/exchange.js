/**
 * Server-only RFC 8693 core extracted from dhw-start's createTargetExchange
 * (AP-10, ADR-0003). The session adapter owns refresh, cache and revocation;
 * neither a portal config import nor a second login flow belongs here.
 */
import { jwtVerify } from 'jose'
import { AuthError, AuthUnavailable, providerJson } from './provider-http.js'

const ACCESS_TOKEN = 'urn:ietf:params:oauth:token-type:access_token'
const BUSINESS_SCOPE = /^[a-z][a-z0-9-]{0,63}:[a-z][a-z0-9-]{0,63}$/
export const TARGET_EXPIRY_RESERVE_SECONDS = 60

function targetTable(targets, clientId, loginAudience) {
  // ASI-002/023: snapshot server policy once. Neither prototypes nor subsequent
  // edits to a caller's options can introduce a grant or redirect credentials.
  if (!targets || typeof targets !== 'object' || Array.isArray(targets)) {
    throw new TypeError('Explicit exchange policy required')
  }
  const table = new Map()
  const pairs = new Set()
  for (const [name, policy] of Object.entries(targets)) {
    const { audience, scopes, extraAudiences, maxLifetimeSeconds } = policy ?? {}
    if (!/^[a-zA-Z][a-zA-Z0-9.-]{0,95}$/.test(name) ||
        typeof audience !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(audience) ||
        [clientId, loginAudience, 'account'].includes(audience) ||
        !Array.isArray(scopes) || scopes.length !== 1 || typeof scopes[0] !== 'string' ||
        !BUSINESS_SCOPE.test(scopes[0]) || !Array.isArray(extraAudiences) ||
        extraAudiences.some((value) => value !== 'account') ||
        !Number.isSafeInteger(maxLifetimeSeconds) ||
        maxLifetimeSeconds <= TARGET_EXPIRY_RESERVE_SECONDS || maxLifetimeSeconds > 900) {
      throw new TypeError('Invalid exchange target')
    }
    // A session adapter can use the name as its cache key only if the same
    // audience/scope pair cannot be configured under several names (AP-10).
    const pair = `${audience}:${scopes[0]}`
    if (pairs.has(pair)) throw new TypeError('Duplicate exchange target')
    pairs.add(pair)
    table.set(name, {
      audience, scope: scopes[0], maxLifetimeSeconds,
      audiences: new Set([audience, ...extraAudiences]),
    })
  }
  return table
}

export function createTargetExchange(
  { issuer, clientId, clientSecret, audience: loginAudience },
  { targets, discover, keys, fetcher = globalThis.fetch, now = Date.now },
) {
  let parsed
  try {
    parsed = new URL(issuer)
  } catch {
    throw new TypeError('Invalid exchange issuer')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      parsed.search || parsed.hash || parsed.href !== issuer || /[?#]/.test(issuer) || issuer.endsWith('/') ||
      typeof clientId !== 'string' || !clientId.trim() ||
      typeof clientSecret !== 'string' || !clientSecret.trim() ||
      typeof discover !== 'function' || typeof keys !== 'function' || typeof fetcher !== 'function' ||
      typeof now !== 'function') {
    throw new TypeError('Invalid exchange configuration')
  }
  const table = targetTable(targets, clientId, loginAudience)
  const endpoint = `${issuer}/protocol/openid-connect/token`

  async function exchange(policy, subjectToken, subject, ensureActive, signal) {
    const started = now()
    let discovery
    try {
      discovery = await discover()
    } catch {
      throw new AuthUnavailable('Exchange discovery unavailable')
    }
    // The shared discovery or signing-key lookup can finish even after our
    // timer won. Do not start another store read or verification in that case.
    signal.throwIfAborted()
    // Same host is insufficient: never send credentials to a different realm.
    if (discovery?.token_endpoint !== endpoint) throw new AuthUnavailable('Untrusted token endpoint')
    await ensureActive()
    signal.throwIfAborted()
    const body = await providerJson(fetcher, endpoint, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: subjectToken,
        subject_token_type: ACCESS_TOKEN,
        requested_token_type: ACCESS_TOKEN,
        audience: policy.audience,
        scope: policy.scope,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    }, { rejectClientError: true, exchangeSignal: signal })
    if (body.token_type !== 'Bearer' || body.issued_token_type !== ACCESS_TOKEN ||
        typeof body.access_token !== 'string' || !body.access_token || body.access_token.length > 16_384 ||
        !Number.isSafeInteger(body.expires_in) || body.expires_in <= TARGET_EXPIRY_RESERVE_SECONDS ||
        body.expires_in > policy.maxLifetimeSeconds) {
      throw new AuthError('Invalid exchange response')
    }
    // AP-01: only the fixed issuer's keys may be used. Never consult a key or
    // URL supplied in the JWT, even if a consumer's resolver supports one.
    const { payload } = await jwtVerify(body.access_token, async (header, token) => {
      if (typeof header.kid !== 'string' || !header.kid || header.kid.length > 256 ||
          ['jku', 'jwk', 'x5u', 'crit'].some((name) => name in header)) {
        throw new AuthError('Invalid exchange signing header')
      }
      signal.throwIfAborted()
      const key = await keys(header, token)
      signal.throwIfAborted()
      return key
    }, {
      algorithms: ['RS256'], issuer, audience: policy.audience, currentDate: new Date(now()),
      requiredClaims: ['exp', 'iat', 'sub', 'azp', 'typ', 'scope'],
    })
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
    const scopes = typeof payload.scope === 'string' ? payload.scope.split(/\s+/) : []
    // Per ADR-0003, a grant conveying a second business area is not narrow
    // enough, even if this app's own table has no entry for the sibling area.
    if (payload.sub !== subject || payload.azp !== clientId || payload.typ !== 'Bearer' ||
        !scopes.includes(policy.scope) || scopes.some((s) => s !== policy.scope && BUSINESS_SCOPE.test(s)) ||
        !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) ||
        payload.iat * 1000 > now() + 10_000 || payload.exp - payload.iat > policy.maxLifetimeSeconds ||
        audiences.some((aud) => !policy.audiences.has(aud))) {
      throw new AuthError('Invalid exchange target claims')
    }
    const expiresAt = Math.min(payload.exp * 1000, started + body.expires_in * 1000)
    signal.throwIfAborted()
    await ensureActive()
    if (expiresAt <= now() + TARGET_EXPIRY_RESERVE_SECONDS * 1000) {
      throw new AuthError('Insufficient exchange lifetime')
    }
    return { accessToken: body.access_token, expiresAt }
  }

  return async (target, subjectToken, subject, ensureActive = () => {}) => {
    const policy = table.get(target)
    if (!policy || typeof subjectToken !== 'string' || !subjectToken ||
        typeof subject !== 'string' || !subject.trim()) {
      throw new AuthError('Invalid exchange request')
    }
    // ADR-0003: discovery/JWKS may not implement AbortSignal. Bound the caller's
    // wait as well as the actual POST; a late discovery must not start a POST.
    const abort = new AbortController()
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        abort.abort()
        reject(new AuthUnavailable('Exchange timed out'))
      }, 5000)
    })
    try {
      return await Promise.race([
        exchange(policy, subjectToken, subject, ensureActive, abort.signal), timeout,
      ])
    } catch (error) {
      // ASI-016: never forward JOSE or provider diagnostics to callers.
      if (error instanceof AuthError) throw error
      throw new AuthError('Exchange rejected')
    } finally {
      clearTimeout(timer)
    }
  }
}
