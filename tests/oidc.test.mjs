/**
 * Real RSA-2048 signatures and authenticated JWE sessions; provider transport
 * alone is synthetic. Mirrors tests/test_oidc.py and tests/test_session_store.py.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'

import * as oidcModule from '../node/oidc.js'
import * as secretsModule from '../node/secrets.js'
import { AuthError, AuthUnavailable, OIDC, erpPictureUrl } from '../node/oidc.js'
import { UnsafeSecret, readSecret } from '../node/secrets.js'

class MemorySessionStore {
  constructor() {
    this.logins = new Map()
    this.sessions = new Map()
  }

  _key(scope, key) {
    return `${scope}\0${key}`
  }

  _put(map, scope, key, value, now, limit) {
    for (const [k, row] of map.entries()) {
      const deadline = Math.min(row.expires, row.absolute ?? row.expires)
      if (deadline <= now) map.delete(k)
    }
    let count = 0
    for (const k of map.keys()) {
      if (k.startsWith(`${scope}\0`)) count++
    }
    if (count >= limit) return false
    const composite = this._key(scope, key)
    if (map.has(composite)) throw new Error('Duplicate key')
    map.set(composite, value)
    return true
  }

  async putLogin(scope, key, state, { now, limit }) {
    return this._put(this.logins, scope, key, state, now, limit)
  }

  async consumeLogin(scope, key) {
    const composite = this._key(scope, key)
    const row = this.logins.get(composite) ?? null
    this.logins.delete(composite)
    return row
  }

  async putSession(scope, key, session, { now, limit }) {
    return this._put(this.sessions, scope, key, session, now, limit)
  }

  async getSession(scope, key) {
    return this.sessions.get(this._key(scope, key)) ?? null
  }

  async replaceSession(scope, key, expectedRevision, session) {
    const composite = this._key(scope, key)
    const row = this.sessions.get(composite)
    if (!row || row.revision !== expectedRevision) return false
    this.sessions.set(composite, session)
    return true
  }

  async deleteSession(scope, key, { expectedRevision } = {}) {
    const composite = this._key(scope, key)
    const row = this.sessions.get(composite)
    if (row && (expectedRevision === undefined || row.revision === expectedRevision)) {
      this.sessions.delete(composite)
    }
  }
}

async function createProvider() {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true })
  const publicJwk = { ...(await exportJWK(publicKey)), kid: 'runtime-key' }
  const privateJwk = { ...(await exportJWK(privateKey)), kid: 'runtime-key' }

  const state = {
    now: Math.floor(Date.now() / 1000),
    // AP-10 member-api tests need a dhw-* client for login and exchange alike.
    clientId: 'fixture-web',
    issuer: 'https://identity.example/realms/test',
    privateKey,
    publicJwk,
    privateJwk,
    accessChanges: {},
    idChanges: {},
    nonce: null,
    challenge: null,
    omitNonce: false,
    refreshes: 0,
    jwksKeys: null,
    onRefreshEntered: null,
    pauseRefresh: null,
    // AP-10 token exchange: recorded forms, response lifetime and an optional
    // async hook (gate) before the answer.
    exchanges: [],
    exchangeSeconds: 240,
    exchangeStatus: 200,
    exchangeChanges: {},
    onExchange: null,
  }

  async function sign(claims, { key = state.privateKey, kid = state.publicJwk.kid, alg = 'RS256' } = {}) {
    return new SignJWT(claims).setProtectedHeader({ alg, kid }).sign(key)
  }

  function atHash(accessToken) {
    const digest = createHash('sha256').update(accessToken, 'ascii').digest()
    return digest.subarray(0, digest.length / 2).toString('base64url')
  }

  async function issueTokens() {
    const base = {
      iss: state.issuer,
      sub: 'synthetic-subject',
      iat: Math.floor(state.now),
      exp: Math.floor(state.now) + 300,
      aud: state.clientId,
    }
    const access = await sign({
      ...base,
      azp: state.clientId,
      typ: 'Bearer',
      realm_access: { roles: ['dhw-member-role'] },
      ...state.accessChanges,
    })
    const idClaims = {
      ...base,
      nonce: state.nonce,
      name: 'Synthetic identity',
      at_hash: atHash(access),
      realm_access: { roles: ['dhw-admin-role'] },
      ...state.idChanges,
    }
    if (state.omitNonce) delete idClaims.nonce
    const idToken = await sign(idClaims)
    return {
      access_token: access,
      id_token: idToken,
      refresh_token: randomBytes(32).toString('base64url'),
      token_type: 'Bearer',
      expires_in: 300,
    }
  }

  async function fetch(url, init = {}) {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('/.well-known/openid-configuration')) {
      return Response.json({
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}/auth`,
        // The exchange core pins Keycloak's exact token endpoint (AP-10).
        token_endpoint: `${state.issuer}/protocol/openid-connect/token`,
        jwks_uri: `${state.issuer}/keys`,
      })
    }
    if (parsed.pathname.endsWith('/keys')) {
      return Response.json({
        keys: state.jwksKeys !== null ? state.jwksKeys : [state.publicJwk],
      })
    }
    if (parsed.pathname.endsWith('/token')) {
      const params = new URLSearchParams(String(init.body ?? ''))
      if (params.get('grant_type') === 'urn:ietf:params:oauth:grant-type:token-exchange') {
        state.exchanges.push(params)
        if (state.onExchange) await state.onExchange(params)
        if (state.exchangeStatus !== 200) {
          return Response.json({ error: 'invalid_request' }, { status: state.exchangeStatus })
        }
        const now = Math.floor(state.now)
        return Response.json({
          access_token: await sign({
            iss: state.issuer, sub: 'synthetic-subject', iat: now, exp: now + state.exchangeSeconds,
            aud: params.get('audience'), azp: state.clientId, typ: 'Bearer',
            scope: params.get('scope'), jti: randomBytes(9).toString('base64url'),
            ...state.exchangeChanges,
          }),
          token_type: 'Bearer',
          issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          expires_in: state.exchangeSeconds,
        })
      }
      if (params.get('grant_type') === 'refresh_token') {
        state.refreshes++
        if (state.onRefreshEntered) state.onRefreshEntered()
        if (state.pauseRefresh) await state.pauseRefresh
      } else {
        const verifier = params.get('code_verifier') ?? ''
        const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
        if (challenge !== state.challenge) {
          return new Response('bad verifier', { status: 400 })
        }
      }
      return Response.json(await issueTokens())
    }
    return new Response('not found', { status: 404 })
  }

  async function rotateKey() {
    const next = await generateKeyPair('RS256', { extractable: true })
    state.privateKey = next.privateKey
    state.publicJwk = { ...(await exportJWK(next.publicKey)), kid: 'rotated-runtime-key' }
    state.privateJwk = { ...(await exportJWK(next.privateKey)), kid: 'rotated-runtime-key' }
  }

  return { state, sign, fetch, rotateKey }
}

function makeFixture(provider, store = new MemorySessionStore(), extraSettings = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'app-kit-oidc-'))
  const clientSecretFile = join(dir, 'client-secret')
  const sessionKeyFile = join(dir, 'session-key')
  writeFileSync(clientSecretFile, randomBytes(32).toString('base64url'), { mode: 0o600 })
  writeFileSync(sessionKeyFile, randomBytes(32).toString('base64url'), { mode: 0o600 })
  chmodSync(clientSecretFile, 0o600)
  chmodSync(sessionKeyFile, 0o600)

  const settings = {
    issuer: provider.state.issuer,
    clientId: provider.state.clientId,
    audience: provider.state.clientId,
    origin: 'https://app.example',
    clientSecretFile,
    sessionKeyFile,
    admissionRoles: ['dhw-member-role'],
    ...extraSettings,
  }
  const auth = new OIDC(settings, {
    store,
    fetch: provider.fetch,
    clock: () => provider.state.now,
  })
  return {
    auth,
    settings,
    store,
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function makeRequest(path = '/', { cookie = '', headers = {} } = {}) {
  const h = new Headers(headers)
  if (cookie) h.set('cookie', cookie)
  return new Request(`https://app.example${path}`, { headers: h })
}

async function signIn(auth, provider) {
  const login = await auth.login()
  const authUrl = new URL(login.location)
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
  provider.state.nonce = authUrl.searchParams.get('nonce')
  provider.state.challenge = authUrl.searchParams.get('code_challenge')
  const bindingCookie = login.setCookie.split(';')[0]
  const callbackPath = `/auth/callback?state=${authUrl.searchParams.get('state')}&code=${randomBytes(18).toString('base64url')}`
  const result = await auth.callback(makeRequest(callbackPath, { cookie: bindingCookie }))
  assert.equal(result.redirectTo, '/')
  const sessionCookie = result.setCookies
    .find((item) => item.startsWith(`${auth.settings.cookieName}=`))
    .split(';')[0]
  return { sessionCookie, callbackPath, bindingCookie, csrf: result.csrf }
}

test('login return is local and bound to the consumed state', async (t) => {
  const provider = await createProvider()
  const fx = makeFixture(provider)
  t.after(fx.cleanup)
  const { auth } = fx
  const cases = JSON.parse(readFileSync(new URL('./login-return.json', import.meta.url), 'utf8'))
  for (const returnTo of [...cases.invalid, '/' + 'a'.repeat(2048)]) {
    await assert.rejects(auth.login({ returnTo }), { message: 'Invalid login return path' })
  }
  for (const returnTo of [...cases.valid, '/' + 'a'.repeat(2047)]) {
    const start = await auth.loginResponse({ returnTo })
    const query = new URL(start.headers.get('location')).searchParams
    assert.equal(query.get('redirect_uri'), 'https://app.example/auth/callback')
    if (returnTo !== '/') {
      assert.ok(![...query.values()].includes(returnTo))
      assert.ok(!start.headers.get('set-cookie').includes(returnTo))
    }
    provider.state.nonce = query.get('nonce')
    provider.state.challenge = query.get('code_challenge')
    const cookie = start.headers.get('set-cookie').split(';')[0]
    const url = `/auth/callback?state=${query.get('state')}&code=${randomBytes(18).toString('base64url')}`
    const result = await auth.callbackResponse(makeRequest(url, { cookie }))
    assert.equal(result.status, 303)
    assert.equal(result.headers.get('location'), returnTo)
    await assert.rejects(auth.callback(makeRequest(url, { cookie })), AuthError)
  }
  // Pre-upgrade logins lack the optional field.
  const seal = auth.seal.bind(auth)
  auth.seal = ({ returnTo, ...rest }) => seal(rest)
  await signIn(auth, provider)
})

test('full code flow: opaque cookie, access-token roles only, encrypted store, no replay', async (t) => {
  const provider = await createProvider()
  const fx = makeFixture(provider)
  t.after(fx.cleanup)

  const { sessionCookie, callbackPath, bindingCookie } = await signIn(fx.auth, provider)
  const sid = sessionCookie.split('=', 2)[1]
  assert.equal(sid.length, 43)
  assert.ok(!sid.includes('.'))

  const session = await fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie }))
  assert.ok(session)
  assert.deepEqual([...session.identity.roles], ['dhw-member-role'])

  const stored = await fx.store.getSession(fx.auth.scope, OIDC.digest(sid))
  const raw = Buffer.from(stored.payload).toString('utf8')
  assert.ok(!raw.includes('access_token'))
  assert.ok(!raw.includes('synthetic-subject'))

  // Single-use login state: replaying callback fails closed.
  await assert.rejects(
    () => fx.auth.callback(makeRequest(callbackPath, { cookie: bindingCookie })),
    AuthError,
  )
})

test('mixed public JWKS uses signature key and rejects encryption kid for JWT verification', async (t) => {
  const provider = await createProvider()
  const fx = makeFixture(provider)
  t.after(fx.cleanup)

  provider.state.jwksKeys = [
    { ...provider.state.publicJwk, kid: 'encryption-key', use: 'enc', alg: 'RSA-OAEP' },
    { ...provider.state.publicJwk, use: 'sig', alg: 'RS256', key_ops: ['verify'] },
  ]
  const { sessionCookie } = await signIn(fx.auth, provider)
  const session = await fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie }))
  assert.deepEqual([...session.identity.roles], ['dhw-member-role'])

  const token = await provider.sign(
    {
      iss: provider.state.issuer,
      sub: 'synthetic-subject',
      iat: provider.state.now,
      exp: provider.state.now + 60,
      aud: 'fixture-web',
      azp: 'fixture-web',
      typ: 'Bearer',
    },
    { kid: 'encryption-key' },
  )
  await assert.rejects(
    () => fx.auth.verifyClaims(token, { audience: 'fixture-web', access: true }),
    AuthError,
  )
})

test('JWKS rejects unusable, ambiguous or private key sets', async (t) => {
  const provider = await createProvider()
  const fx = makeFixture(provider)
  t.after(fx.cleanup)

  const cases = [
    [{ ...provider.state.publicJwk, use: 'enc', alg: 'RSA-OAEP' }],
    [provider.state.publicJwk, provider.state.publicJwk],
    [provider.state.privateJwk],
    [null, provider.state.publicJwk],
    [{ ...provider.state.publicJwk, key_ops: ['encrypt'] }],
    [{ ...provider.state.publicJwk, alg: 'PS256' }],
  ]
  for (const jwksKeys of cases) {
    provider.state.jwksKeys = jwksKeys
    await assert.rejects(() => fx.auth.provider(true), AuthUnavailable)
  }
})

test('negative access-token and ID-token claims are rejected', async (t) => {
  const accessNegatives = [
    { iss: 'https://foreign.example' },
    { aud: 'foreign' },
    { azp: 'foreign' },
    { typ: 'ID' },
    { exp: 1 },
    { nbf: 9999999999 },
    { iat: 9999999999 },
    { sub: null },
    { realm_access: { roles: 'dhw-member-role' } },
  ]
  for (const accessChanges of accessNegatives) {
    const provider = await createProvider()
    const fx = makeFixture(provider)
    provider.state.accessChanges = accessChanges
    await assert.rejects(() => signIn(fx.auth, provider), AuthError)
    fx.cleanup()
  }

  for (const idChanges of [{ nonce: 'wrong' }, { sub: 'foreign' }, { aud: 'foreign' }, { at_hash: 'bad' }]) {
    const provider = await createProvider()
    const fx = makeFixture(provider)
    provider.state.idChanges = idChanges
    await assert.rejects(() => signIn(fx.auth, provider), AuthError)
    fx.cleanup()
  }
})

test('refresh updates roles, revokes on role loss or subject change, checks optional nonce', async (t) => {
  const provider = await createProvider()
  const fx = makeFixture(provider)
  t.after(fx.cleanup)

  const { sessionCookie } = await signIn(fx.auth, provider)
  provider.state.now += 301
  provider.state.omitNonce = true
  provider.state.accessChanges = { realm_access: { roles: ['dhw-member-role', 'fixture-lk'] } }
  const refreshed = await fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie }))
  assert.ok(refreshed.identity.roles.has('fixture-lk'))
  assert.equal(provider.state.refreshes, 1)

  provider.state.now += 301
  provider.state.omitNonce = false
  provider.state.idChanges = { nonce: 'wrong' }
  assert.equal(await fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie })), null)

  // Role revocation invalidates session.
  provider.state.idChanges = {}
  provider.state.accessChanges = {}
  const second = await signIn(fx.auth, provider)
  provider.state.now += 301
  provider.state.accessChanges = { realm_access: { roles: [] } }
  assert.equal(await fx.auth.authenticate(makeRequest('/', { cookie: second.sessionCookie })), null)
  assert.equal(await fx.auth.authenticate(makeRequest('/', { cookie: second.sessionCookie })), null)
})

test('concurrent refresh across two workers rotates only once and logout wins during refresh', async (t) => {
  const provider = await createProvider()
  const fx = makeFixture(provider)
  t.after(fx.cleanup)

  const { sessionCookie } = await signIn(fx.auth, provider)
  const otherWorker = new OIDC(fx.settings, {
    store: fx.store,
    fetch: provider.fetch,
    clock: () => provider.state.now,
  })
  provider.state.now += 301
  const [a, b] = await Promise.all([
    fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie })),
    otherWorker.authenticate(makeRequest('/', { cookie: sessionCookie })),
  ])
  assert.ok(a && b)
  assert.equal(provider.state.refreshes, 1)

  // Logout during in-flight refresh prevents session revival.
  let entered
  const enteredPromise = new Promise((resolve) => {
    entered = resolve
  })
  let resume
  provider.state.onRefreshEntered = entered
  provider.state.pauseRefresh = new Promise((resolve) => {
    resume = resolve
  })
  provider.state.now += 301

  const inFlight = fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie }))
  await enteredPromise
  const logoutReq = makeRequest('/auth/logout', {
    cookie: sessionCookie,
    headers: { origin: 'https://app.example' },
  })
  await assert.rejects(
    () => fx.auth.logout(logoutReq, { csrfToken: 'wrong', expectedCsrf: a.csrf }),
    AuthError,
  )
  const logoutRes = await fx.auth.logoutResponse(logoutReq, {
    csrfToken: a.csrf,
    expectedCsrf: a.csrf,
  })
  assert.equal(logoutRes.status, 204)
  resume()
  assert.equal(await inFlight, null)
  assert.equal(await fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie })), null)
})

test('service allowlist, audience, key rollover and unsigned token rejection', async (t) => {
  const provider = await createProvider()
  const fx = makeFixture(provider)
  t.after(fx.cleanup)

  await fx.auth.provider()
  await provider.rotateKey()

  const token = await provider.sign({
    iss: provider.state.issuer,
    sub: 'service',
    iat: provider.state.now,
    exp: provider.state.now + 60,
    typ: 'Bearer',
    azp: 'fixture-reader',
    aud: 'fixture-api',
    scope: 'protocols:read',
  })
  const accepted = await fx.auth.verifyClaims(token, {
    audience: 'fixture-api',
    access: true,
    allowedClients: ['fixture-reader'],
  })
  assert.equal(accepted.sub, 'service')

  await assert.rejects(
    () => fx.auth.verifyClaims(token, { audience: 'fixture-api', access: true, allowedClients: [] }),
    AuthError,
  )
  await assert.rejects(
    () => fx.auth.verifyClaims(token, { audience: 'fixture-web', access: true }),
    AuthError,
  )
  await assert.rejects(
    () =>
      fx.auth.verifyClaims('eyJhbGciOiJub25lIn0.e30.', {
        audience: 'fixture-api',
        access: true,
        allowedClients: ['fixture-reader'],
      }),
    AuthError,
  )
})

test('readSecret rejects symlinks, group/world readable files and missing store fails closed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'app-kit-sec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const secretPath = join(dir, 'secret')
  writeFileSync(secretPath, 'valid-secret-value\n', { mode: 0o600 })
  chmodSync(secretPath, 0o600)
  assert.equal(readSecret(secretPath), 'valid-secret-value')

  chmodSync(secretPath, 0o644)
  assert.throws(() => readSecret(secretPath), UnsafeSecret)

  chmodSync(secretPath, 0o600)
  const linkPath = join(dir, 'link')
  symlinkSync(secretPath, linkPath)
  assert.throws(() => readSecret(linkPath), UnsafeSecret)

  const avatarVectors = JSON.parse(
    readFileSync(new URL('./fixtures/erp-avatar-vectors.json', import.meta.url), 'utf8'),
  )
  for (const valid of avatarVectors.valid) assert.equal(erpPictureUrl(valid), valid)
  for (const invalid of avatarVectors.invalid) assert.equal(erpPictureUrl(invalid), null)

  assert.throws(
    () =>
      new OIDC(
        {
          issuer: 'https://identity.example/realms/test',
          clientId: 'fixture-web',
          audience: 'fixture-web',
          origin: 'https://app.example',
          clientSecretFile: secretPath,
          sessionKeyFile: secretPath,
          admissionRoles: ['dhw-member-role'],
        },
        {},
      ),
    TypeError,
  )
})

test('idle expiry, failed refresh claim isolation, callback validation and cross-site CSRF rejection', async (t) => {
  const provider = await createProvider()
  const fx = makeFixture(provider)
  t.after(fx.cleanup)

  // Idle expiry is not extended.
  const first = await signIn(fx.auth, provider)
  provider.state.now += fx.auth.settings.idleSeconds
  assert.equal(await fx.auth.authenticate(makeRequest('/', { cookie: first.sessionCookie })), null)
  assert.equal(provider.state.refreshes, 0)

  // Callback rejects unknown/duplicated parameters and foreign iss.
  const login = await fx.auth.login()
  const state = new URL(login.location).searchParams.get('state')
  const binding = login.setCookie.split(';')[0]
  for (const badPath of [
    `/auth/callback?state=${state}&code=abc&extra=1`,
    `/auth/callback?state=${state}&code=a&code=b`,
    `/auth/callback?state=${state}&code=abc&iss=https://evil.example`,
  ]) {
    await assert.rejects(() => fx.auth.callback(makeRequest(badPath, { cookie: binding })), AuthError)
  }

  // CSRF rejects cross-site Sec-Fetch-Site even with matching token.
  const crossSite = makeRequest('/auth/logout', {
    headers: { origin: 'https://app.example', 'sec-fetch-site': 'cross-site' },
  })
  assert.throws(() => fx.auth.requireCsrf(crossSite, first.csrf, first.csrf), AuthError)

  // Failed refresh deletes the pending claim and never restores the old token.
  const second = await signIn(fx.auth, provider)
  provider.state.now += 301
  provider.state.accessChanges = { sub: 'different-subject' }
  assert.equal(await fx.auth.authenticate(makeRequest('/', { cookie: second.sessionCookie })), null)
  const sid = second.sessionCookie.split('=', 2)[1]
  assert.equal(await fx.store.getSession(fx.auth.scope, OIDC.digest(sid)), null)
})

test('transient IdP outage preserves valid sessions on discovery and refresh (#20)', async (t) => {
  const provider = await createProvider()
  const fx = makeFixture(provider)
  t.after(fx.cleanup)

  const { sessionCookie } = await signIn(fx.auth, provider)
  provider.state.now += 10 // Access token still valid; only discovery cache expired.
  fx.auth._cacheUntil = 0
  const realFetch = fx.auth.fetch
  fx.auth.fetch = async () => new Response('', { status: 503 })
  // Cached JWKS keeps locally valid access tokens working during a brief outage.
  assert.ok(await fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie })))
  // Without any cached JWKS (cold worker), 503 raises AuthUnavailable without deleting the session.
  fx.auth._cache = null
  await assert.rejects(
    () => fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie })),
    AuthUnavailable,
  )
  fx.auth.fetch = realFetch
  const recovered = await fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie }))
  assert.ok(recovered)

  // Transient 503, 429 rate-limit and network failure during refresh restore the pre-refresh session.
  provider.state.now += 301
  fx.auth.fetch = async () => new Response('', { status: 503 })
  await assert.rejects(
    () => fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie })),
    AuthUnavailable,
  )
  fx.auth.fetch = async (url, init) => {
    if (String(url).endsWith('/token')) {
      return new Response('', { status: 429 })
    }
    return realFetch(url, init)
  }
  await assert.rejects(
    () => fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie })),
    AuthUnavailable,
  )
  fx.auth.fetch = async () => {
    throw new TypeError('network down')
  }
  await assert.rejects(
    () => fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie })),
    AuthUnavailable,
  )
  fx.auth.fetch = realFetch
  const afterRefreshRecovery = await fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie }))
  assert.ok(afterRefreshRecovery)

  // Logout during a failing refresh still wins: rollback CAS must never revive the session.
  let entered
  const enteredPromise = new Promise((resolve) => {
    entered = resolve
  })
  let resume
  const pause = new Promise((resolve) => {
    resume = resolve
  })
  provider.state.now += 301
  fx.auth.fetch = async (url, init) => {
    if (String(url).endsWith('/token')) {
      entered()
      await pause
      return new Response('', { status: 503 })
    }
    return realFetch(url, init)
  }
  const failingRefresh = fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie }))
  await enteredPromise
  await fx.auth.logout(
    makeRequest('/auth/logout', {
      cookie: sessionCookie,
      headers: { origin: 'https://app.example' },
    }),
    { csrfToken: afterRefreshRecovery.csrf, expectedCsrf: afterRefreshRecovery.csrf },
  )
  resume()
  await assert.rejects(() => failingRefresh, AuthUnavailable)
  fx.auth.fetch = realFetch
  assert.equal(await fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie })), null)

  // Explicit 400 from token endpoint (revoked/rotated refresh token) ends the session.
  const second = await signIn(fx.auth, provider)
  provider.state.now += 301
  fx.auth.fetch = async (url, init) => {
    if (String(url).endsWith('/token')) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 })
    }
    return realFetch(url, init)
  }
  assert.equal(await fx.auth.authenticate(makeRequest('/', { cookie: second.sessionCookie })), null)
  const sid = second.sessionCookie.split('=', 2)[1]
  assert.equal(await fx.store.getSession(fx.auth.scope, OIDC.digest(sid)), null)
})

test('abandoned refresh claim expires after 30s so user can re-login cleanly (#20)', async (t) => {
  const provider = await createProvider()
  const fx = makeFixture(provider)
  t.after(fx.cleanup)

  const { sessionCookie } = await signIn(fx.auth, provider)
  const sid = sessionCookie.split('=', 2)[1]
  const key = OIDC.digest(sid)
  const original = await fx.store.getSession(fx.auth.scope, key)
  // Simulate a worker crashing immediately after committing a refresh claim.
  await fx.store.replaceSession(fx.auth.scope, key, original.revision, {
    expires: provider.state.now + 30,
    absolute: original.absolute,
    revision: -(original.revision + 1),
    payload: original.payload,
  })
  provider.state.now += 31
  assert.equal(await fx.auth.authenticate(makeRequest('/', { cookie: sessionCookie })), null)
})

test('Keycloak 1-client template enforces AP-01 defaults and d.ts exports match runtime', () => {
  for (const [dtsPath, runtime] of [
    ['../node/oidc.d.ts', oidcModule],
    ['../node/secrets.d.ts', secretsModule],
  ]) {
    const dts = readFileSync(new URL(dtsPath, import.meta.url), 'utf8')
    const declared = [...dts.matchAll(/^export (?:class|function) (\w+)/gm)].map((m) => m[1])
    assert.ok(declared.length > 0)
    for (const name of declared) {
      assert.equal(typeof runtime[name], 'function', `Missing runtime export ${name} from ${dtsPath}`)
    }
  }
  const template = JSON.parse(
    readFileSync(new URL('../deploy/keycloak-web-client.template.json', import.meta.url), 'utf8'),
  )
  assert.equal(template.publicClient, false)
  assert.equal(template.standardFlowEnabled, true)
  assert.equal(template.implicitFlowEnabled, false)
  assert.equal(template.directAccessGrantsEnabled, false)
  assert.equal(template.serviceAccountsEnabled, false)
  assert.equal(template.fullScopeAllowed, false)
  assert.equal(template.attributes['pkce.code.challenge.method'], 'S256')
  assert.deepEqual(template.defaultClientScopes, ['basic', 'profile', 'roles'])
  assert.equal(template.protocolMappers[0].config['included.client.audience'], template.clientId)
  assert.equal(template.protocolMappers[0].config['access.token.claim'], 'true')
  assert.equal(template.protocolMappers[0].config['id.token.claim'], 'false')
  assert.ok(!('secret' in template))
})

// --- AP-10: session adapter for the RFC 8693 core ------------------------------

const EXCHANGE_TARGETS = {
  directory: {
    audience: 'dhw-member-api', scopes: ['directory:read'],
    extraAudiences: ['account'], maxLifetimeSeconds: 900,
  },
  building: {
    audience: 'dhw-building-api', scopes: ['energy:read'],
    extraAudiences: ['account'], maxLifetimeSeconds: 900,
  },
}

/** Equality that never prints either credential on failure (ASI-006). */
function sameSecret(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.length === b.length &&
    createHash('sha256').update(a).digest().equals(createHash('sha256').update(b).digest())
}

function within(promise, ms = 2000) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('gate timeout')), ms)
  })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

/** Holds every exchange answer until opened; `entered` resolves on the first POST. */
function holdExchanges(provider) {
  let enter
  let open
  const entered = new Promise((resolve) => { enter = resolve })
  const released = new Promise((resolve) => { open = resolve })
  provider.state.onExchange = async () => {
    enter()
    await within(released)
  }
  return { entered: () => within(entered), open }
}

async function rejectsWith(promise, kind) {
  let caught
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.equal(caught instanceof kind, true, `expected ${kind.name}`)
  return caught
}

async function exchangeFixture(t, extra = {}, clientId = undefined) {
  const provider = await createProvider()
  provider.state.now = Math.floor(provider.state.now)
  if (clientId) provider.state.clientId = clientId
  const fx = makeFixture(provider, new MemorySessionStore(), { exchangeTargets: EXCHANGE_TARGETS, ...extra })
  t.after(fx.cleanup)
  async function session() {
    const login = await signIn(fx.auth, provider)
    const request = makeRequest('/', { cookie: login.sessionCookie })
    assert.ok(await fx.auth.authenticate(request))
    return { ...login, request }
  }
  return { provider, fx, auth: fx.auth, session }
}

test('AP-10 default deny, strict start-up policy and unknown targets', async (t) => {
  const provider = await createProvider()
  const plain = makeFixture(provider)
  t.after(plain.cleanup)
  const { sessionCookie } = await signIn(plain.auth, provider)
  const request = makeRequest('/', { cookie: sessionCookie })
  assert.ok(await plain.auth.authenticate(request))
  await rejectsWith(plain.auth.exchange(request, 'directory'), TypeError)

  const bad = [
    { directory: { ...EXCHANGE_TARGETS.directory, audience: 'fixture-web' } },
    { directory: { ...EXCHANGE_TARGETS.directory, scopes: ['directory:read', 'directory:write'] } },
    { directory: EXCHANGE_TARGETS.directory, copy: EXCHANGE_TARGETS.directory },
    JSON.parse('{"__proto__": {"audience": "dhw-member-api", "scopes": ["directory:read"],' +
      ' "extraAudiences": [], "maxLifetimeSeconds": 300}}'),
    [],
  ]
  for (const exchangeTargets of bad) {
    assert.throws(() => new OIDC({ ...plain.settings, exchangeTargets }, {
      store: new MemorySessionStore(), fetch: provider.fetch, clock: () => provider.state.now,
    }), TypeError)
  }

  // Edits to the caller's policy after start have no effect (snapshot).
  const mutable = structuredClone(EXCHANGE_TARGETS)
  const { auth, provider: p2, fx } = await exchangeFixture(t, { exchangeTargets: mutable })
  mutable.directory.audience = 'dhw-building-api'
  mutable.directory.scopes[0] = 'energy:read'
  mutable.extra = { ...EXCHANGE_TARGETS.building }
  const { request: current } = await (async () => {
    const login = await signIn(auth, p2)
    const r = makeRequest('/', { cookie: login.sessionCookie })
    assert.ok(await auth.authenticate(r))
    return { request: r }
  })()
  for (const target of ['extra', 'unknown', '__proto__', 'toString', 'constructor']) {
    await rejectsWith(auth.exchange(current, target), TypeError)
  }
  assert.equal(p2.state.exchanges.length, 0)
  await auth.exchange(current, 'directory')
  assert.equal(p2.state.exchanges[0].get('audience'), 'dhw-member-api')
  assert.equal(p2.state.exchanges[0].get('scope'), 'directory:read')
  assert.equal(fx.settings.exchangeTargets, mutable)
})

test('AP-10 exchange needs the request object this instance authenticated', async (t) => {
  const { provider, fx, auth, session } = await exchangeFixture(t)
  const { sessionCookie, request } = await session()
  // Never authenticated, or authenticated by another instance: no binding.
  await rejectsWith(auth.exchange(makeRequest('/', { cookie: sessionCookie }), 'directory'), AuthError)
  const other = new OIDC(fx.settings, {
    store: fx.store, fetch: provider.fetch, clock: () => provider.state.now,
  })
  const foreign = makeRequest('/', { cookie: sessionCookie })
  assert.ok(await other.authenticate(foreign))
  await rejectsWith(auth.exchange(foreign, 'directory'), AuthError)
  await rejectsWith(auth.exchange(null, 'directory'), AuthError)
  assert.equal(provider.state.exchanges.length, 0)
  // A later failed authenticate() on the same object removes its binding.
  const stale = makeRequest('/', { cookie: sessionCookie })
  assert.ok(await auth.authenticate(stale))
  provider.state.now += auth.settings.idleSeconds + 1
  assert.equal(await auth.authenticate(stale), null)
  provider.state.now -= auth.settings.idleSeconds + 1
  await rejectsWith(auth.exchange(stale, 'directory'), AuthError)
  // The subject token is the sealed login token; nothing is put on the request.
  const token = await auth.exchange(request, 'directory')
  const form = provider.state.exchanges.at(-1)
  assert.equal(form.get('client_id'), 'fixture-web')
  assert.equal(Object.keys(request).length, 0)
  assert.equal(typeof token, 'string')
})

test('AP-10 login token carrying a configured target audience or scope is refused', async (t) => {
  for (const change of [{ aud: ['fixture-web', 'dhw-member-api'] }, { scope: 'openid energy:read' }]) {
    const { provider, auth } = await exchangeFixture(t)
    provider.state.accessChanges = change
    await rejectsWith(signIn(auth, provider), AuthError)
    // A pure login configuration is unchanged by this rule.
    const plain = makeFixture(provider)
    t.after(plain.cleanup)
    await signIn(plain.auth, provider)
  }
})

test('AP-10 grants are separate per session and target and cached per generation', async (t) => {
  const { provider, auth, session } = await exchangeFixture(t)
  const one = await session()
  const two = await session()
  const a = await auth.exchange(one.request, 'directory')
  const b = await auth.exchange(two.request, 'directory')
  const c = await auth.exchange(one.request, 'building')
  assert.equal(provider.state.exchanges.length, 3)
  assert.equal(sameSecret(a, b) || sameSecret(a, c), false)
  assert.equal(sameSecret(await auth.exchange(one.request, 'directory'), a), true)
  assert.equal(provider.state.exchanges.length, 3)
})

test('AP-10 concurrent requests of one session share one exchange', async (t) => {
  const { provider, auth, session } = await exchangeFixture(t)
  const { sessionCookie, request } = await session()
  const second = makeRequest('/', { cookie: sessionCookie })
  assert.ok(await auth.authenticate(second))
  const gate = holdExchanges(provider)
  const first = auth.exchange(request, 'directory')
  const other = auth.exchange(second, 'directory')
  await gate.entered()
  gate.open()
  const [x, y] = await within(Promise.all([first, other]))
  assert.equal(sameSecret(x, y), true)
  assert.equal(provider.state.exchanges.length, 1)
})

test('AP-10 idle touch keeps the generation; exchange never extends the session', async (t) => {
  const { provider, fx, auth, session } = await exchangeFixture(t)
  const { sessionCookie, request } = await session()
  const token = await auth.exchange(request, 'directory')
  provider.state.now += 10
  const touched = makeRequest('/', { cookie: sessionCookie })
  assert.ok(await auth.authenticate(touched))
  const key = OIDC.digest(sessionCookie.split('=', 2)[1])
  const before = await fx.store.getSession(auth.scope, key)
  provider.state.now += 10
  assert.equal(sameSecret(await auth.exchange(request, 'directory'), token), true)
  assert.equal(sameSecret(await auth.exchange(touched, 'directory'), token), true)
  assert.equal(provider.state.exchanges.length, 1)
  const after = await fx.store.getSession(auth.scope, key)
  assert.equal(after.expires, before.expires)
  assert.equal(after.revision, before.revision)
})

test('AP-10 61 s left is a cache hit, 60 s means a new exchange', async (t) => {
  const { provider, auth, session } = await exchangeFixture(t)
  const { request } = await session()
  await auth.exchange(request, 'directory')
  provider.state.now += 240 - 61
  await auth.exchange(request, 'directory')
  assert.equal(provider.state.exchanges.length, 1)
  provider.state.now += 1
  await auth.exchange(request, 'directory')
  assert.equal(provider.state.exchanges.length, 2)
})

test('AP-10 refresh is a new generation, even with an identical access token', async (t) => {
  const { provider, auth, session } = await exchangeFixture(t)
  const t0 = provider.state.now
  // Fixed iat/exp: the refresh returns a byte-identical access token.
  provider.state.accessChanges = { iat: t0, exp: t0 + 300 }
  const { sessionCookie, request } = await session()
  const old = await auth.exchange(request, 'directory')
  provider.state.now += 241
  const refreshed = makeRequest('/', { cookie: sessionCookie })
  assert.ok(await auth.authenticate(refreshed))
  assert.equal(provider.state.refreshes, 1)
  await rejectsWith(auth.exchange(request, 'directory'), AuthError)
  const fresh = await auth.exchange(refreshed, 'directory')
  assert.equal(sameSecret(fresh, old), false)
  assert.equal(provider.state.exchanges.length, 2)
  assert.equal(auth._exchanged.size, 1)
})

test('AP-10 logout while an exchange is pending discards the late answer', async (t) => {
  const { provider, auth, session } = await exchangeFixture(t)
  const { sessionCookie, request, csrf } = await session()
  const gate = holdExchanges(provider)
  const pending = auth.exchange(request, 'directory')
  await gate.entered()
  const logout = makeRequest('/auth/logout', {
    cookie: sessionCookie, headers: { origin: 'https://app.example' },
  })
  await auth.logout(logout, { csrfToken: csrf, expectedCsrf: csrf })
  gate.open()
  await rejectsWith(within(pending), AuthError)
  assert.equal(auth._exchanged.size, 0)
  assert.equal(auth._exchangeFlights.size, 0)
  assert.equal(auth._activeExchanges, 0)
})

test('AP-10 no POST for a refresh claim, an expired login token or a store outage', async (t) => {
  const { provider, fx, auth, session } = await exchangeFixture(t)
  const { sessionCookie, request } = await session()
  const key = OIDC.digest(sessionCookie.split('=', 2)[1])
  const row = await fx.store.getSession(auth.scope, key)
  await fx.store.replaceSession(auth.scope, key, row.revision, { ...row, revision: -(row.revision + 1) })
  await rejectsWith(auth.exchange(request, 'directory'), AuthError)
  await fx.store.replaceSession(auth.scope, key, -(row.revision + 1), row)
  // Idle-valid session, but its sealed login access token has expired.
  provider.state.now += 301
  await rejectsWith(auth.exchange(request, 'directory'), AuthError)
  provider.state.now -= 301
  const read = fx.store.getSession
  fx.store.getSession = async () => { throw new Error('store detail') }
  const error = await rejectsWith(auth.exchange(request, 'directory'), AuthUnavailable)
  assert.equal(error.message.includes('store detail'), false)
  fx.store.getSession = read
  assert.equal(provider.state.exchanges.length, 0)
})

test('AP-10 expired discovery cannot authorize a new POST or resolve a stale signing key', async (t) => {
  for (const phase of ['discovery', 'verification']) {
    const { provider, auth, session } = await exchangeFixture(t)
    const { request } = await session()
    const expire = () => {
      auth._cacheUntil = 0
      auth.fetch = async (url, init) => String(url).endsWith('/token')
        ? provider.fetch(url, init) : new Response(null, { status: 503 })
    }
    if (phase === 'discovery') expire()
    else provider.state.onExchange = expire
    await rejectsWith(auth.exchange(request, 'directory'), AuthUnavailable)
    assert.equal(provider.state.exchanges.length, phase === 'discovery' ? 0 : 1)
    assert.equal(auth._exchanged.size, 0)
  }
})

test('AP-10 expiry during unseal stops even a cache hit', async (t) => {
  const { provider, auth, session } = await exchangeFixture(t, { idleSeconds: 60 })
  const { request } = await session()
  await auth.exchange(request, 'directory')
  const unseal = auth.unseal.bind(auth)
  auth.unseal = async (row) => {
    const data = await unseal(row)
    provider.state.now += 60
    return data
  }
  await rejectsWith(auth.exchange(request, 'directory'), AuthError)
  assert.equal(provider.state.exchanges.length, 1)
})

test('AP-10 revoked but unfinished exchanges still count against the 32-flight limit', async (t) => {
  const { provider, auth, session } = await exchangeFixture(t)
  // The provider fixture shares PKCE state, so complete logins before fanning out.
  const sessions = []
  for (let i = 0; i < 33; i++) sessions.push(await session())
  const full = Promise.withResolvers()
  const release = Promise.withResolvers()
  provider.state.onExchange = () => {
    if (provider.state.exchanges.length === 32) full.resolve()
    return within(release.promise)
  }
  const pending = Promise.allSettled(sessions.slice(0, 32).map(({ request }) =>
    auth.exchange(request, 'directory')))
  const overflow = sessions[32].request
  try {
    await within(full.promise)
    const { sessionCookie, csrf } = sessions[0]
    const logout = makeRequest('/auth/logout', {
      cookie: sessionCookie, headers: { origin: 'https://app.example' },
    })
    await auth.logout(logout, { csrfToken: csrf, expectedCsrf: csrf })
    await rejectsWith(auth.exchange(overflow, 'directory'), AuthUnavailable)
    assert.equal(provider.state.exchanges.length, 32)
  } finally {
    release.resolve()
  }
  const results = await within(pending)
  assert.equal(results[0].status, 'rejected')
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 31)
  assert.equal(typeof await auth.exchange(overflow, 'directory'), 'string')
  assert.equal(provider.state.exchanges.length, 33)
})

test('AP-10 failures clean up and the next call starts afresh, without retry', async (t) => {
  const { provider, auth, session } = await exchangeFixture(t)
  const { request } = await session()
  provider.state.exchangeStatus = 503
  await rejectsWith(auth.exchange(request, 'directory'), AuthUnavailable)
  provider.state.exchangeStatus = 400
  const refused = await rejectsWith(auth.exchange(request, 'directory'), AuthError)
  assert.equal(refused instanceof AuthUnavailable, false)
  assert.equal(provider.state.exchanges.length, 2)
  assert.equal(auth._exchangeFlights.size, 0)
  assert.equal(auth._activeExchanges, 0)
  assert.equal(auth._exchanged.size, 0)
  provider.state.exchangeStatus = 200
  assert.equal(typeof await auth.exchange(request, 'directory'), 'string')
  assert.equal(provider.state.exchanges.length, 3)
})

test('AP-10 discardExchange drops exactly the used grant, also when late', async (t) => {
  const { provider, auth, session } = await exchangeFixture(t)
  const { request } = await session()
  const first = await auth.exchange(request, 'directory')
  auth.discardExchange(request, 'directory', 'some-other-token')
  auth.discardExchange(request, 'building', first)
  assert.equal(sameSecret(await auth.exchange(request, 'directory'), first), true)
  auth.discardExchange(request, 'directory', first)
  const second = await auth.exchange(request, 'directory')
  assert.equal(provider.state.exchanges.length, 2)
  // A late 401 for the old token must not evict the newer grant.
  auth.discardExchange(request, 'directory', first)
  assert.equal(sameSecret(await auth.exchange(request, 'directory'), second), true)
  assert.equal(provider.state.exchanges.length, 2)
})

test('AP-10 a grant discarded while a waiter re-checks the store is not returned', async (t) => {
  const { provider, fx, auth, session } = await exchangeFixture(t)
  const { request } = await session()
  const read = fx.store.getSession.bind(fx.store)
  let reads = 0
  fx.store.getSession = async (...args) => {
    const row = await read(...args)
    // Reads: pre-check, before POST, after answer, then the waiter's final one.
    if (++reads === 4) {
      const [grant] = auth._exchanged.values()
      auth.discardExchange(request, 'directory', grant.accessToken)
    }
    return row
  }
  await rejectsWith(auth.exchange(request, 'directory'), AuthError)
  assert.equal(reads, 4)
  assert.equal(provider.state.exchanges.length, 1)
})

test('AP-09 directory client: real login, signed exchange, exact grant discard on 401', async (t) => {
  const { DirectoryClient, DirectoryRejected } = await import('../node/directory.js')
  const { provider, auth, session } = await exchangeFixture(t)
  const { request } = await session()
  const member = { id: `m_${'A'.repeat(22)}`, given_name: 'Erika', family_name: 'Beispiel' }
  const seen = []
  let status = 200
  const client = new DirectoryClient(auth, {
    origin: 'https://member-api.internal',
    fetch: async (url, init) => {
      seen.push(init.headers.authorization)
      return Response.json(status === 200 ? { members: [member] } : { error: {} }, {
        status,
        headers: { 'cache-control': 'no-store', 'x-request-id': init.headers['x-request-id'] },
      })
    },
  })
  assert.deepEqual(await client.members(request, { requestId: 'req-1' }), [member])
  const [grant] = auth._exchanged.values()
  assert.equal(sameSecret(seen[0], `Bearer ${grant.accessToken}`), true)
  assert.equal(provider.state.exchanges[0].get('audience'), 'dhw-member-api')
  status = 401
  await rejectsWith(client.members(request, { requestId: 'req-2' }), DirectoryRejected)
  assert.equal(auth._exchanged.size, 0)
  status = 200
  await client.members(request, { requestId: 'req-3' })
  assert.equal(provider.state.exchanges.length, 2)
  assert.equal(sameSecret(seen[2], seen[0]), false)
})

// AP-10: only an explicit opt-in may load code from a second checkout.
if (process.env.AP10_MEMBER_API) {
  test('AP-10 directory client against the real compiled member-api', async (t) => {
    const { memberApi, injectFetch } = await import('./ap10-member-api.mjs')
    const { DirectoryClient, DirectoryRejected } = await import('../node/directory.js')
    const origin = 'https://member-api.internal'
    // A dhw-* client for login and exchange alike; the API's allowlist is
    // configured independently, never derived from token claims.
    const { provider, auth, session } = await exchangeFixture(t, {}, 'dhw-test-app')
    const config = { publicJwk: provider.state.publicJwk, issuer: provider.state.issuer }
    const allowed = await memberApi({ ...config, clients: ['dhw-test-app'] })
    t.after(() => allowed.close())
    const foreign = await memberApi({ ...config, clients: ['dhw-other-app'] })
    t.after(() => foreign.close())
    let calls = 0
    const counted = (api) => {
      const fetch = injectFetch(api, origin)
      return (url, init) => {
        calls++
        return fetch(url, init)
      }
    }
    const client = new DirectoryClient(auth, { origin, fetch: counted(allowed) })
    provider.state.exchangeChanges = { realm_access: { roles: ['dhw-member-role'] } }

    const member = await session()
    const members = await client.members(member.request, { requestId: 'req-members' })
    assert.deepEqual(members.map(({ given_name: g, family_name: f }) => `${g} ${f}`),
      ['Erika Beispiel', 'Erika Beispiel'])
    assert.notEqual(members[0].id, members[1].id)
    const groups = await client.groups(member.request, { requestId: 'req-groups' })
    assert.equal(groups.length, 6)
    // Committee rule: the group role counts, even without the member role.
    const committee = await client.groupMembers(member.request, 'ag-haus', { requestId: 'req-ag' })
    assert.equal(committee.length, 2)
    assert.equal(committee.filter((m) => members.some((x) => x.id === m.id)).length, 1)
    assert.equal(provider.state.exchanges.length, 1)
    assert.equal(calls, 3)

    // No member role in the grant: API 403, exactly that grant dropped, no retry.
    provider.state.exchangeChanges = { realm_access: { roles: [] } }
    const outsider = await session()
    const denied = await rejectsWith(client.members(outsider.request, { requestId: 'req-403' }),
      DirectoryRejected)
    assert.equal(denied.status, 403)
    assert.equal(calls, 4)
    assert.equal(auth._exchanged.size, 1)

    // Client not allowlisted by that API: 401 drops only the member's grant.
    const other = new DirectoryClient(auth, { origin, fetch: counted(foreign) })
    const error = await rejectsWith(other.members(member.request, { requestId: 'req-401' }),
      DirectoryRejected)
    assert.equal(error.status, 401)
    assert.equal(calls, 5)
    assert.equal(auth._exchanged.size, 0)
    provider.state.exchangeChanges = { realm_access: { roles: ['dhw-member-role'] } }
    await client.members(member.request, { requestId: 'req-again' })
    assert.equal(provider.state.exchanges.length, 3)
  })
}
