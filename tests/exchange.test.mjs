/**
 * AP-10 / ADR-0003: Node exchange core with a synthetic provider and real RS256
 * signatures. Session coordination belongs to the adapter and is tested there.
 */

import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'

import { createTargetExchange } from '@diehauswirtschaft/app-kit/exchange'
import { AuthError, AuthUnavailable } from '@diehauswirtschaft/app-kit/oidc'
import {
  CLIENT_ID, ENDPOINT, ISSUER, SUBJECT, TARGETS, exactForm, grant, json, provider, same,
} from './exchange-fixture.mjs'

const DIRECTORY = { audience: 'dhw-member-api', scope: 'directory:read' }

function validProvider(options = {}) {
  return provider({ respond: async (state) => json(await grant(state, 'directory')), ...options })
}

async function rejects(promise, kind = AuthError) {
  // Fail with the class name only: messages could otherwise carry upstream text.
  let caught
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.equal(caught instanceof kind, true, `expected ${kind.name}`)
  return caught
}

test('directory grant: one fixed POST, deadline from JWT and expires_in', async () => {
  const state = validProvider()
  const calls = []
  const result = await state.exchange('directory', state.subjectToken, SUBJECT, () => {
    calls.push(state.posts.length)
  })
  assert.equal(result.expiresAt, (state.t + 240) * 1000)
  const expected = await grant(state, 'directory')
  assert.equal(same(result.accessToken, expected.access_token), true)
  assert.equal(state.posts.length, 1)
  assert.equal(state.posts[0].url, ENDPOINT)
  assert.equal(state.posts[0].init.method, 'POST')
  assert.equal(exactForm(state, state.posts[0].form, DIRECTORY), true)
  // ensureActive runs before the POST and again after the verified answer.
  assert.deepEqual(calls, [0, 1])
})

test('invalid policy or configuration refuses to start', () => {
  const base = TARGETS.directory
  const settings = { issuer: ISSUER, clientId: CLIENT_ID, clientSecret: randomBytes(32).toString('base64url') }
  const deps = { discover: async () => ({}), keys: async () => null, fetcher: async () => null }
  const policies = [
    undefined, [], { directory: { ...base, audience: CLIENT_ID } },
    { directory: { ...base, audience: 'account' } },
    { directory: { ...base, audience: '*' } },
    { directory: { ...base, scopes: ['directory:read', 'directory:write'] } },
    { directory: { ...base, scopes: ['directory:read energy:read'] } },
    { directory: { ...base, scopes: ['profile'] } },
    { directory: { ...base, extraAudiences: ['dhw-building-api'] } },
    { directory: { ...base, maxLifetimeSeconds: 60 } },
    { directory: { ...base, maxLifetimeSeconds: 901 } },
    { directory: { ...base, maxLifetimeSeconds: 300.5 } },
    { directory: base, copy: { ...base } },
    { 'bad name!': base },
  ]
  for (const targets of policies) {
    assert.throws(() => createTargetExchange(settings, { ...deps, targets }), TypeError)
  }
  for (const issuer of [`${ISSUER}/`, 'http://identity.example/realms/test', `${ISSUER}?x=1`]) {
    assert.throws(
      () => createTargetExchange({ ...settings, issuer }, { ...deps, targets: TARGETS }), TypeError,
    )
  }
  assert.throws(() => createTargetExchange(
    { ...settings, clientSecret: ' ' }, { ...deps, targets: TARGETS }), TypeError)
})

test('mutating the configured policy after start has no effect', async () => {
  const targets = {
    directory: { ...TARGETS.directory, scopes: ['directory:read'], extraAudiences: ['account'] },
  }
  const state = validProvider({ targets })
  targets.directory.audience = 'dhw-building-api'
  targets.directory.scopes[0] = 'energy:read'
  targets.directory.extraAudiences.push('dhw-building-api')
  targets.other = { ...TARGETS.building }
  await state.exchange('directory', state.subjectToken, SUBJECT)
  assert.equal(exactForm(state, state.posts[0].form, DIRECTORY), true)
  await rejects(state.exchange('other', state.subjectToken, SUBJECT))
  assert.equal(state.posts.length, 1)
})

test('unknown and prototype target names never reach the provider', async () => {
  const state = validProvider()
  for (const target of ['unknown', '__proto__', 'constructor', 'toString', 'hasOwnProperty', '']) {
    await rejects(state.exchange(target, state.subjectToken, SUBJECT))
  }
  await rejects(state.exchange('directory', '', SUBJECT))
  await rejects(state.exchange('directory', state.subjectToken, ' '))
  assert.equal(state.posts.length, 0)
  assert.equal(state.discoveries, 0)
})

test('a discovered endpoint other than the fixed one gets no credentials', async () => {
  const endpoints = [
    'https://identity.example/realms/other/protocol/openid-connect/token',
    `${ISSUER}/protocol/openid-connect/token/`,
    `${ISSUER}/protocol/openid-connect/auth`,
    `${ENDPOINT}?client=other`,
    'https://other.example/realms/test/protocol/openid-connect/token',
    undefined,
  ]
  for (const token_endpoint of endpoints) {
    const state = validProvider({ discover: async () => ({ token_endpoint }) })
    await rejects(state.exchange('directory', state.subjectToken, SUBJECT), AuthUnavailable)
    assert.equal(state.posts.length, 0)
  }
})

test('an unknown additional business scope is no narrow grant', async () => {
  for (const scope of ['directory:read directory:write', 'directory:read members:read']) {
    const state = provider({
      respond: async (current) => json(await grant(current, 'directory', { claims: { scope } })),
    })
    await rejects(state.exchange('directory', state.subjectToken, SUBJECT))
    assert.equal(state.posts.length, 1)
  }
})

test('redirects are never followed', async () => {
  const state = provider({
    respond: async () => new Response(null, { status: 302, headers: { location: ENDPOINT } }),
  })
  await rejects(state.exchange('directory', state.subjectToken, SUBJECT), AuthUnavailable)
  assert.equal(state.posts[0].init.redirect, 'error')
  assert.equal(state.posts.length, 1)
})

test('only a JSON content type is accepted', async () => {
  for (const contentType of ['text/html', 'text/plain; charset=utf-8', null]) {
    const state = provider({
      respond: async (current) => json(await grant(current, 'directory'), { contentType }),
    })
    await rejects(state.exchange('directory', state.subjectToken, SUBJECT), AuthUnavailable)
  }
})

function chunked(bytes, size) {
  let offset = 0
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close()
      controller.enqueue(bytes.subarray(offset, offset + size))
      offset += size
    },
  })
}

for (const [size, ok] of [[65_536, true], [65_537, false]]) {
  for (const mode of ['length', 'chunks']) {
    test(`response of ${size} bytes (${mode}) ${ok ? 'is accepted' : 'is refused'}`, async () => {
      const state = provider({
        respond: async (current) => {
          const text = JSON.stringify(await grant(current, 'directory'))
          const bytes = new TextEncoder().encode(text.padEnd(size, ' '))
          assert.equal(bytes.length, size)
          // Chunked: no Content-Length, so only the streaming count can stop it.
          const body = mode === 'chunks' ? chunked(bytes, 4096) : bytes
          const headers = new Headers({ 'content-type': 'application/json' })
          if (mode === 'length') headers.set('content-length', String(size))
          return new Response(body, { headers })
        },
      })
      const result = state.exchange('directory', state.subjectToken, SUBJECT)
      if (ok) assert.equal((await result).expiresAt, (state.t + 240) * 1000)
      else await rejects(result, AuthUnavailable)
      assert.equal(state.posts.length, 1)
    })
  }
}

test('invalid or excessive declared length is refused even for a short valid body', async () => {
  for (const length of ['65537', '20x']) {
    const state = provider({ respond: async (current) => {
      const response = json(await grant(current, 'directory'))
      response.headers.set('content-length', length)
      return response
    } })
    await rejects(state.exchange('directory', state.subjectToken, SUBJECT), AuthUnavailable)
  }
})

test('a delayed signing key cannot restart session checks after the deadline', { timeout: 2000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const state = validProvider({ beforeKey: () => {
    entered.resolve()
    return resume.promise
  } })
  let checks = 0
  const pending = state.exchange('directory', state.subjectToken, SUBJECT, () => { checks++ })
  await entered.promise
  t.mock.timers.tick(5000)
  await rejects(pending, AuthUnavailable)
  resume.resolve()
  await tick()
  assert.equal(checks, 1)
  assert.equal(state.posts.length, 1)
})

test('5 s budget expires during discovery and no late POST follows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let finish
  const state = validProvider({
    discover: () => new Promise((resolve) => {
      finish = () => resolve({ token_endpoint: ENDPOINT })
    }),
  })
  let active = 0
  const pending = state.exchange('directory', state.subjectToken, SUBJECT, () => {
    active++
  })
  let settled = false
  pending.then(() => {}, () => {}).finally(() => {
    settled = true
  })
  await tick()
  t.mock.timers.tick(4999)
  await tick()
  assert.equal(settled, false)
  assert.equal(state.posts.length, 0)
  t.mock.timers.tick(1)
  await rejects(pending, AuthUnavailable)
  finish()
  for (let i = 0; i < 5; i++) await tick()
  assert.equal(state.posts.length, 0)
  assert.equal(active, 0)
})

test('outages and refusals expose no provider diagnostics and are not retried', async () => {
  const leak = 'upstream-diagnostic-with-client-secret'
  const cases = [
    [() => json({ error: leak }, { status: 503 }), AuthUnavailable, false],
    [() => json({ error: leak }, { status: 500 }), AuthUnavailable, false],
    [() => json({ error: leak }, { status: 400 }), AuthError, true],
    [() => json({ error: leak }, { status: 401 }), AuthError, true],
    [() => json({ error: leak }, { status: 403 }), AuthError, true],
    [() => { throw new Error(leak) }, AuthUnavailable, false],
    [() => new Response(`{"${leak}"`, { headers: { 'content-type': 'application/json' } }),
      AuthUnavailable, false],
  ]
  for (const [respond, kind, refusal] of cases) {
    const state = provider({ respond })
    const error = await rejects(state.exchange('directory', state.subjectToken, SUBJECT), kind)
    assert.equal(error instanceof AuthUnavailable, !refusal)
    assert.equal(String(error.message).includes(leak), false)
    assert.equal(error.cause, undefined)
    assert.equal(JSON.stringify(Object.entries(error)).includes(leak), false)
    assert.equal(state.posts.length, 1)
    assert.equal(state.discoveries, 1)
  }
  const failing = validProvider({ discover: async () => { throw new Error(leak) } })
  const error = await rejects(
    failing.exchange('directory', failing.subjectToken, SUBJECT), AuthUnavailable,
  )
  assert.equal(String(error.message).includes(leak), false)
  assert.equal(failing.posts.length, 0)
})

test('ensureActive before the POST stops the exchange', async () => {
  const state = validProvider()
  await rejects(state.exchange('directory', state.subjectToken, SUBJECT, () => {
    throw new AuthError('Session ended')
  }))
  assert.equal(state.posts.length, 0)
})

test('ensureActive after the answer discards the grant without retry', async () => {
  const state = validProvider()
  let calls = 0
  await rejects(state.exchange('directory', state.subjectToken, SUBJECT, async () => {
    calls++
    if (calls === 2) throw new AuthError('Session ended')
  }))
  assert.equal(calls, 2)
  assert.equal(state.posts.length, 1)
})

test('time spent in ensureActive cannot consume the 60 s reserve', async () => {
  const state = validProvider()
  let calls = 0
  await rejects(state.exchange('directory', state.subjectToken, SUBJECT, () => {
    // The answer leaves 240 s; the final check must still see more than 60 s.
    if (++calls === 2) state.clock += 180_000
  }))
  assert.equal(state.posts.length, 1)
})

test('a non-AuthError from ensureActive becomes a generic AuthError', async () => {
  const state = validProvider()
  const error = await rejects(state.exchange('directory', state.subjectToken, SUBJECT, () => {
    throw new Error('store detail')
  }))
  assert.equal(error.message.includes('store detail'), false)
  assert.equal(state.posts.length, 0)
})
