/**
 * AP-10: synthetic provider for the Node exchange core. Keys and secrets exist
 * only in memory for one test run (ASI-004); nothing here reads a checkout path.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { SignJWT, generateKeyPair } from 'jose'

import { createTargetExchange } from '@diehauswirtschaft/app-kit/exchange'

export const ISSUER = 'https://identity.example/realms/test'
export const ENDPOINT = `${ISSUER}/protocol/openid-connect/token`
export const CLIENT_ID = 'fixture-web'
export const SUBJECT = 'synthetic-subject'
export const ACCESS_TOKEN = 'urn:ietf:params:oauth:token-type:access_token'
export const KID = 'runtime-key'

export const TARGETS = Object.freeze({
  directory: {
    audience: 'dhw-member-api', scopes: ['directory:read'],
    extraAudiences: ['account'], maxLifetimeSeconds: 900,
  },
  building: {
    audience: 'dhw-building-api', scopes: ['energy:read'],
    extraAudiences: ['account'], maxLifetimeSeconds: 900,
  },
})

const { publicKey, privateKey } = await generateKeyPair('RS256')

/** Constant-time equality whose failure never prints either value (ASI-006). */
export function same(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const digest = (value) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(left), digest(right))
}

export async function sign(claims, { foreignKey = false } = {}) {
  const key = foreignKey ? (await generateKeyPair('RS256')).privateKey : privateKey
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: KID }).sign(key)
}

export function json(value, { status = 200, contentType = 'application/json' } = {}) {
  const headers = contentType === null ? {} : { 'content-type': contentType }
  return new Response(JSON.stringify(value), { status, headers })
}

/**
 * Builds one exchange function with a recording provider. `respond(t)` returns
 * the token endpoint Response; the clock is whole-second epoch t, in ms.
 */
export function provider({
  t = Math.floor(Date.now() / 1000), respond, discover, targets = TARGETS, fetcher, beforeKey,
} = {}) {
  const state = {
    t,
    clock: t * 1000,
    secret: randomBytes(32).toString('base64url'),
    subjectToken: randomBytes(32).toString('base64url'),
    posts: [],
    discoveries: 0,
  }
  const record = async (url, init) => {
    state.posts.push({ url: String(url), init, form: new URLSearchParams(init.body) })
    return respond(state, url, init)
  }
  state.exchange = createTargetExchange(
    { issuer: ISSUER, clientId: CLIENT_ID, clientSecret: state.secret, audience: CLIENT_ID },
    {
      targets,
      discover: discover ?? (async () => {
        state.discoveries++
        return { token_endpoint: ENDPOINT }
      }),
      keys: async (header) => {
        if (header.kid !== KID) throw new Error('unknown kid')
        await beforeKey?.()
        return publicKey
      },
      fetcher: fetcher ?? record,
      now: () => state.clock,
    },
  )
  return state
}

/** A standard valid grant for `target`, overridable per test. */
export async function grant(state, target, { claims = {}, response = {}, seconds = 240 } = {}) {
  const { audience, scopes } = TARGETS[target]
  const token = await sign({
    iss: ISSUER, sub: SUBJECT, azp: CLIENT_ID, typ: 'Bearer', aud: audience,
    scope: scopes[0], iat: state.t, exp: state.t + seconds, ...claims,
  })
  return {
    access_token: token, token_type: 'Bearer', issued_token_type: ACCESS_TOKEN,
    expires_in: seconds, ...response,
  }
}

/** True only for exactly the fixed RFC 8693 form plus client credentials. */
export function exactForm(state, form, { audience, scope }) {
  const expected = {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token_type: ACCESS_TOKEN,
    requested_token_type: ACCESS_TOKEN,
    audience,
    scope,
    client_id: CLIENT_ID,
  }
  const names = [...form.keys()].sort()
  const wanted = [...Object.keys(expected), 'subject_token', 'client_secret'].sort()
  return names.length === wanted.length && names.every((name, i) => name === wanted[i]) &&
    names.every((name) => form.getAll(name).length === 1) &&
    Object.entries(expected).every(([name, value]) => form.get(name) === value) &&
    same(form.get('subject_token'), state.subjectToken) &&
    same(form.get('client_secret'), state.secret)
}
