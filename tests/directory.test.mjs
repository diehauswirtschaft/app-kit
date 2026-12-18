/**
 * AP-09/AP-10: directory client with a stub OIDC instance and a synthetic API.
 * Real login and signed exchange are covered in tests/oidc.test.mjs.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { setImmediate as tick } from 'node:timers/promises'

import {
  DirectoryClient, DirectoryError, DirectoryRejected, DirectoryUnavailable,
} from '@diehauswirtschaft/app-kit/directory'
import { AuthError, AuthUnavailable, OIDC } from '@diehauswirtschaft/app-kit/oidc'

const ORIGIN = 'https://member-api.internal'
const RID = 'req-1'
const DIRECTORY = {
  audience: 'dhw-member-api', scopes: ['directory:read'], extraAudiences: ['account'],
  maxLifetimeSeconds: 900,
}
// Synthetic, clearly fictional entries; two people share a name on purpose.
const MEMBERS = [
  { id: `m_${'A'.repeat(22)}`, given_name: 'Erika', family_name: 'Beispiel' },
  { id: `m_${'B'.repeat(22)}`, given_name: 'Erika', family_name: 'Beispiel' },
  { id: `m_${'C'.repeat(22)}`, given_name: 'Max', family_name: 'Muster' },
]

function same(a, b) {
  const digest = (v) => createHash('sha256').update(String(v)).digest('hex')
  return typeof a === 'string' && typeof b === 'string' && digest(a) === digest(b)
}

/** An OIDC instance in type only: exchange and discard are recorded stubs. */
function stubAuth({ targets = { directory: DIRECTORY }, exchange } = {}) {
  const auth = Object.create(OIDC.prototype)
  const state = { token: randomBytes(24).toString('base64url'), exchanges: [], discards: [] }
  auth.settings = { exchangeTargets: targets }
  auth.exchange = async (request, target) => {
    state.exchanges.push(target)
    if (exchange) return exchange()
    return state.token
  }
  auth.discardExchange = (request, target, used) => state.discards.push({ target, used })
  return { auth, state }
}

function json(body, { status = 200, headers = {} } = {}) {
  const raw = typeof body === 'string' || body instanceof Uint8Array || body instanceof ReadableStream
  const content = raw ? body : JSON.stringify(body)
  return new Response(content, {
    status,
    headers: {
      'content-type': 'application/json', 'cache-control': 'no-store', 'x-request-id': RID,
      ...headers,
    },
  })
}

function setup(respond = () => json({ members: MEMBERS }), options = {}) {
  const { auth, state } = stubAuth(options)
  const calls = []
  const client = new DirectoryClient(auth, {
    origin: ORIGIN,
    fetch: async (url, init) => {
      calls.push({ url, init })
      return respond(url, init)
    },
  })
  return { client, auth, state, calls }
}

async function rejects(promise, kind) {
  let caught
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.equal(caught instanceof kind, true, `expected ${kind.name}`)
  return caught
}

test('members: one fixed GET with only the exchanged bearer, frozen API format', async () => {
  const { client, state, calls } = setup()
  const result = await client.members({}, { requestId: RID })
  assert.deepEqual(result, MEMBERS) // order and namesakes with distinct IDs kept
  assert.equal(Object.isFrozen(result) && result.every(Object.isFrozen), true)
  const [{ url, init }] = calls
  assert.equal(url, `${ORIGIN}/internal/v1/directory/members`)
  assert.equal(init.method, 'GET')
  assert.equal(init.credentials, 'omit')
  assert.equal(init.cache, 'no-store')
  assert.equal(init.redirect, 'error')
  assert.deepEqual(Object.keys(init.headers).sort(),
    ['accept', 'accept-encoding', 'authorization', 'x-request-id'])
  assert.equal(same(init.headers.authorization, `Bearer ${state.token}`), true)
  assert.equal(init.headers['x-request-id'], RID)
  assert.equal(init.headers.accept, 'application/json')
  assert.equal(init.headers['accept-encoding'], 'identity')
  // No app cache: every call exchanges (auth may reuse its grant) and asks again.
  await client.members({}, { requestId: RID })
  assert.equal(calls.length, 2)
  assert.deepEqual(state.exchanges, ['directory', 'directory'])
})

test('groups and group members use the contract paths', async () => {
  const groups = { groups: [{ key: 'ag-haus', label: 'AG Haus' }] }
  const { client, calls } = setup((url) =>
    json(url.endsWith('/groups') ? groups : { members: MEMBERS.slice(0, 1) }))
  assert.deepEqual(await client.groups({}, { requestId: RID }), groups.groups)
  assert.equal((await client.groupMembers({}, 'ug-betriebssystem', { requestId: RID })).length, 1)
  assert.deepEqual(calls.map((call) => new URL(call.url).pathname), [
    '/internal/v1/directory/groups',
    '/internal/v1/directory/groups/ug-betriebssystem/members',
  ])
})

test('start-up requires the directory target and a fixed explicit HTTPS origin', () => {
  for (const targets of [
    {}, { other: DIRECTORY }, { directory: { ...DIRECTORY, audience: 'dhw-building-api' } },
    { directory: { ...DIRECTORY, scopes: ['energy:read'] } },
  ]) {
    assert.throws(() => new DirectoryClient(stubAuth({ targets }).auth, { origin: ORIGIN }), TypeError)
  }
  assert.throws(() => new DirectoryClient({ settings: { exchangeTargets: { directory: DIRECTORY } } },
    { origin: ORIGIN }), TypeError)
  const { auth } = stubAuth()
  for (const origin of [
    'http://member-api.internal', `${ORIGIN}/`, 'https://user@member-api.internal', `${ORIGIN}/x`,
    `${ORIGIN}?x=1`, `${ORIGIN}#x`, 'https://member api.internal', `${ORIGIN}\\x`, `${ORIGIN}\n`,
    'https://Member-API.internal', `${ORIGIN}:0`, `${ORIGIN}:65536`, ` ${ORIGIN}`, undefined,
    new URL(ORIGIN),
  ]) {
    assert.throws(() => new DirectoryClient(auth, { origin }), TypeError)
  }
  assert.ok(new DirectoryClient(auth, { origin: `${ORIGIN}:8443` }))
})

test('invalid request ID or group key fails before exchange or fetch', async () => {
  const { client, state, calls } = setup()
  for (const requestId of ['', '-x', 'a'.repeat(129), 'a b', 'a\n', 1, undefined]) {
    await rejects(client.members({}, { requestId }), TypeError)
  }
  for (const key of ['unknown', '../members', 'AG-HAUS', 'toString', undefined]) {
    await rejects(client.groupMembers({}, key, { requestId: RID }), TypeError)
  }
  assert.equal(state.exchanges.length + calls.length, 0)
})

test('exchange errors pass unchanged and nothing is fetched without a grant', async () => {
  for (const failure of [new AuthError('x'), new AuthUnavailable('y')]) {
    const { client, calls } = setup(undefined, { exchange: () => { throw failure } })
    assert.equal(await rejects(client.members({}, { requestId: RID }), AuthError), failure)
    assert.equal(calls.length, 0)
  }
})

for (const status of [400, 401, 403, 404, 302, 500, 503]) {
  test(`HTTP ${status}: fixed error, no retry, discard only on 401/403`, async () => {
    const { client, state, calls } = setup(() => json(
      { error: { message: 'provider detail Erika' } },
      { status, headers: { location: `${ORIGIN}/elsewhere` } },
    ))
    const kind = [400, 401, 403, 404].includes(status) ? DirectoryRejected : DirectoryUnavailable
    const error = await rejects(client.groupMembers({}, 'ag-haus', { requestId: RID }), kind)
    assert.equal(error instanceof DirectoryError, true)
    assert.equal(/Erika|detail|elsewhere/.test(error.message), false)
    assert.equal(error.cause, undefined)
    assert.equal(calls.length, 1)
    if (status === 401 || status === 403) {
      assert.equal(error.status, status)
      assert.equal(state.discards.length, 1)
      assert.equal(state.discards[0].target, 'directory')
      assert.equal(same(state.discards[0].used, state.token), true)
    } else {
      assert.equal(state.discards.length, 0)
    }
  })
}

const emoji = '\u{1F600}'
const invalidResponses = {
  'no-store missing': () => json({ members: MEMBERS }, { headers: { 'cache-control': 'max-age=60' } }),
  'other request ID': () => json({ members: MEMBERS }, { headers: { 'x-request-id': 'other' } }),
  'HTML': () => json({ members: MEMBERS }, { headers: { 'content-type': 'text/html' } }),
  'compressed': () => json({ members: MEMBERS }, { headers: { 'content-encoding': 'gzip' } }),
  'too long declared': () => json({ members: MEMBERS },
    { headers: { 'content-length': String(4 * 1024 * 1024 + 1) } }),
  'not JSON': () => json('not json'),
  'invalid UTF-8': () => json(new Uint8Array([0x7b, 0xff, 0x7d])),
  'lone surrogate': () => json(`{"members":[{"id":"${MEMBERS[0].id}","given_name":"\\ud800",` +
    '"family_name":"x"}]}'),
  'proto key': () => json(`{"members":[],"__proto__":{}}`),
  'extra top field': () => json({ members: MEMBERS, next: 1 }),
  'extra member field': () => json({ members: [{ ...MEMBERS[0], email: 'x' }] }),
  'bad ID': () => json({ members: [{ ...MEMBERS[0], id: '123' }] }),
  'duplicate ID': () => json({ members: [MEMBERS[0], { ...MEMBERS[0], given_name: 'Max' }] }),
  'name over 100 code points': () => json({ members: [{ ...MEMBERS[0], given_name: emoji.repeat(101) }] }),
  'null name': () => json({ members: [{ ...MEMBERS[0], family_name: null }] }),
  'members not a list': () => json({ members: { 0: MEMBERS[0] } }),
  'top-level list': () => json([MEMBERS]),
}

for (const [name, respond] of Object.entries(invalidResponses)) {
  test(`invalid response is discarded as a whole: ${name}`, async () => {
    const { client, calls } = setup(respond)
    const error = await rejects(client.members({}, { requestId: RID }), DirectoryUnavailable)
    assert.equal(/Erika|ud800/.test(error.message), false)
    assert.equal(calls.length, 1)
  })
}

test('names count Unicode code points; groups must be catalogue keys, once', async () => {
  const wide = [{ ...MEMBERS[0], given_name: emoji.repeat(100) }]
  assert.equal((await setup(() => json({ members: wide })).client.members({}, { requestId: RID }))
    .length, 1)
  for (const groups of [
    [{ key: 'admins', label: 'x' }],
    [{ key: 'ag-haus', label: 'AG Haus' }, { key: 'ag-haus', label: 'AG Haus' }],
    [{ key: 'ag-haus', label: 1 }],
  ]) {
    await rejects(setup(() => json({ groups })).client.groups({}, { requestId: RID }),
      DirectoryUnavailable)
  }
})

function chunked(bytes, extra = {}) {
  let offset = 0
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close()
      controller.enqueue(bytes.subarray(offset, offset + 65536))
      offset += 65536
    },
    ...extra,
  })
}

for (const size of [4 * 1024 * 1024, 4 * 1024 * 1024 + 1]) {
  test(`chunked body of ${size} bytes without Content-Length`, async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ members: MEMBERS }).padEnd(size, ' '))
    const { client } = setup(() => json(chunked(bytes)))
    const result = client.members({}, { requestId: RID })
    if (size === 4 * 1024 * 1024) assert.equal((await result).length, 3)
    else await rejects(result, DirectoryUnavailable)
  })
}

test('10 s budget covers the stream; a stalled stream is closed without awaiting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let cancelled = false
  const stalled = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"members": '))
    },
    pull() {
      return new Promise(() => {})
    },
    cancel() {
      cancelled = true
      return new Promise(() => {}) // a peer that never confirms the close
    },
  })
  const { client } = setup(() => json(stalled))
  const pending = client.members({}, { requestId: RID })
  await tick()
  t.mock.timers.tick(10_000)
  await rejects(pending, DirectoryUnavailable)
  assert.equal(cancelled, true)
})

test('a fetch that ignores the abort signal still ends after 10 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let aborted = false
  const { client } = setup((url, init) => {
    init.signal.addEventListener('abort', () => { aborted = true })
    return new Promise(() => {})
  })
  const pending = client.members({}, { requestId: RID })
  await tick()
  t.mock.timers.tick(10_000)
  await rejects(pending, DirectoryUnavailable)
  assert.equal(aborted, true)
})

test('a late response after timeout is closed without consuming its body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const late = Promise.withResolvers()
  const { client } = setup(() => late.promise)
  const pending = client.members({}, { requestId: RID })
  await tick()
  t.mock.timers.tick(10_000)
  await rejects(pending, DirectoryUnavailable)
  let cancelled = false
  late.resolve(json(new ReadableStream({ cancel() { cancelled = true } })))
  await tick()
  assert.equal(cancelled, true)
})

test('many small chunks preserve multi-byte names and the original order', async () => {
  const members = [...MEMBERS, { ...MEMBERS[0], id: `m_${'D'.repeat(22)}`, given_name: 'Jörg' }]
  const bytes = new TextEncoder().encode(JSON.stringify({ members }))
  const { client } = setup(() => json(chunked(bytes, {
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })))
  assert.deepEqual(await client.members({}, { requestId: RID }), members)
})

test('transport failure exposes no URL or detail', async () => {
  const { client } = setup(() => { throw new TypeError(`fetch failed ${ORIGIN} Erika`) })
  const error = await rejects(client.members({}, { requestId: RID }), DirectoryUnavailable)
  assert.equal(/fetch failed|member-api|Erika/.test(error.message), false)
  assert.equal(error.cause, undefined)
})
