/**
 * Opt-in AP-10 comparison for the Node exchange core, mirroring
 * tests/ap10_exchange.py: pass the shared draft via AP10_CASES. The library never
 * loads it, and no case is copied into app-kit.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { AuthError, AuthUnavailable } from '@diehauswirtschaft/app-kit/oidc'
import {
  ACCESS_TOKEN, CLIENT_ID, ENDPOINT, ISSUER, SUBJECT, TARGETS, exactForm, json, provider, sign,
} from './exchange-fixture.mjs'

const source = process.env.AP10_CASES
if (!source) throw new Error('AP10_CASES required for the opt-in AP-10 comparison')
const profile = JSON.parse(readFileSync(source, 'utf8'))
if (profile.version !== '1-draft.1') throw new Error('Unsupported AP-10 profile')
const { fixture, cases } = profile
const ids = cases.map((item) => item.id)
if (cases.length !== 35 || new Set(ids).size !== 35) throw new Error('Unexpected AP-10 case set')
const target = Object.keys(TARGETS).find((name) =>
  TARGETS[name].audience === fixture.audience && TARGETS[name].scopes[0] === fixture.scope)
if (!target) throw new Error('AP-10 fixture target not configured')

for (const item of cases) {
  test(`AP-10 ${item.id}`, async () => {
    const state = provider({
      respond: async (current) => {
        if (item.status) return json({ error: 'invalid_request' }, { status: item.status })
        const claims = {
          iss: ISSUER, sub: SUBJECT, azp: CLIENT_ID, typ: 'Bearer',
          aud: fixture.audience, scope: fixture.scope,
          iat: current.t, exp: current.t + fixture.seconds,
          ...(item.claims ?? {}),
        }
        for (const [name, seconds] of Object.entries(item.offsets ?? {})) {
          claims[name] = current.t + seconds
        }
        if (item.omitClaim) delete claims[item.omitClaim]
        const fields = {
          access_token: await sign(claims, { foreignKey: Boolean(item.foreignKey) }),
          token_type: 'Bearer',
          issued_token_type: ACCESS_TOKEN,
          expires_in: fixture.seconds,
          ...(item.response ?? {}),
        }
        if (item.omitField) delete fields[item.omitField]
        return json(fields)
      },
    })
    let actual = null
    try {
      const result = await state.exchange(target, state.subjectToken, SUBJECT)
      assert.equal(typeof result.accessToken === 'string' && result.accessToken.length > 0, true)
      // Compare only the deadline in ms, never credentials (ASI-006).
      actual = result.expiresAt - state.t * 1000
    } catch (error) {
      assert.equal(error instanceof AuthError, true, 'only AuthError may escape')
      assert.equal(error instanceof AuthUnavailable, item.status === 503)
    }
    assert.equal(state.posts.length, 1)
    assert.equal(state.posts[0].url, ENDPOINT)
    assert.equal(exactForm(state, state.posts[0].form, fixture), true, 'fixed exchange form')
    assert.equal(actual, item.expectSeconds === null ? null : item.expectSeconds * 1000)
  })
}
