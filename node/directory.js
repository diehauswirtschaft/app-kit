/**
 * AP-09/AP-10: server-side client for the internal member directory (draft,
 * not released). Mirrors src/app_kit/directory.py. The person's token is
 * exchanged by the authenticating OIDC instance (RFC 8693) and sent solely to
 * the fixed operations of contracts/internal/member-api.yaml. Nothing is
 * cached here and nothing is passed to a browser.
 */
import { OIDC } from './oidc.js'

const TARGET = 'directory'
const AUDIENCE = 'dhw-member-api'
const SCOPE = 'directory:read'
// Closed catalogue (AP-09): a key is never free text, so no path can be injected.
export const GROUP_KEYS = Object.freeze([
  'leitungskreis', 'ag-haus', 'ag-markt', 'ag-strategie', 'ag-gemeinschaft', 'ug-betriebssystem',
])
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const MEMBER_ID = /^m_[A-Za-z0-9_-]{22}$/
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const ORIGIN = new RegExp(`^https://(?:${LABEL}\\.)*${LABEL}(?::([1-9][0-9]{0,4}))?$`)
const JSON_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i
// Local transport limits, not contract terms: bound memory and waiting time.
const MAX_BYTES = 4 * 1024 * 1024
const TIMEOUT_MS = 10_000

/** Fixed public texts only: never provider bodies, URLs, tokens or personal data. */
export class DirectoryError extends Error {
  constructor(message) {
    super(message)
    this.name = 'DirectoryError'
  }
}

export class DirectoryRejected extends DirectoryError {
  constructor(status) {
    super(`Directory rejected the request (${status})`)
    this.name = 'DirectoryRejected'
    this.status = status
  }
}

export class DirectoryUnavailable extends DirectoryError {
  constructor(message = 'Directory unavailable') {
    super(message)
    this.name = 'DirectoryUnavailable'
  }
}

function invalid() {
  return new DirectoryUnavailable('Invalid directory response')
}

function exactObject(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

function text(value, limit = Infinity) {
  // JSON escapes can yield lone surrogates; maxLength counts code points.
  return typeof value === 'string' && value.isWellFormed() &&
    (value.length <= limit || (value.length <= 2 * limit && [...value].length <= limit))
}

function members(data) {
  // Contract: exactly {members: [{id, given_name, family_name}]}. One bad item
  // discards the whole list; order and same-named people are kept (AP-09).
  if (!exactObject(data, ['members']) || !Array.isArray(data.members)) throw invalid()
  const ids = new Set()
  const result = data.members.map((item) => {
    if (!exactObject(item, ['id', 'given_name', 'family_name']) || !text(item.id) ||
        !MEMBER_ID.test(item.id) || !text(item.given_name, 100) || !text(item.family_name, 100) ||
        ids.has(item.id)) {
      throw invalid()
    }
    // Duplicate IDs (not names) would make a selection ambiguous.
    ids.add(item.id)
    return Object.freeze({ id: item.id, given_name: item.given_name, family_name: item.family_name })
  })
  return Object.freeze(result)
}

function groups(data) {
  if (!exactObject(data, ['groups']) || !Array.isArray(data.groups)) throw invalid()
  const keys = new Set()
  const result = data.groups.map((item) => {
    if (!exactObject(item, ['key', 'label']) || !GROUP_KEYS.includes(item.key) ||
        !text(item.label) || keys.has(item.key)) {
      throw invalid()
    }
    keys.add(item.key)
    return Object.freeze({ key: item.key, label: item.label })
  })
  return Object.freeze(result)
}

function checkOrigin(value) {
  // ASI-023: one fixed explicit HTTPS origin; requests can never choose a URL.
  const match = typeof value === 'string' ? ORIGIN.exec(value) : null
  if (!match || (match[1] !== undefined && Number(match[1]) > 65535)) {
    throw new TypeError('Explicit HTTPS directory origin required')
  }
  return value
}

export class DirectoryClient {
  #auth
  #origin
  #fetch

  constructor(auth, { origin, fetch = globalThis.fetch } = {}) {
    const policy = auth instanceof OIDC && Object.hasOwn(auth.settings.exchangeTargets, TARGET)
      ? auth.settings.exchangeTargets[TARGET]
      : null
    // Explicit opt-in only: the app's validated exchange table must hold the
    // directory target with exactly this audience and scope (AP-10).
    if (!policy || policy.audience !== AUDIENCE || policy.scopes?.length !== 1 ||
        policy.scopes[0] !== SCOPE || typeof fetch !== 'function') {
      throw new TypeError('Directory exchange target not configured')
    }
    this.#auth = auth
    this.#origin = checkOrigin(origin)
    this.#fetch = fetch
  }

  async members(request, { requestId } = {}) {
    return members(await this.#get(request, '/internal/v1/directory/members', requestId))
  }

  async groups(request, { requestId } = {}) {
    return groups(await this.#get(request, '/internal/v1/directory/groups', requestId))
  }

  async groupMembers(request, key, { requestId } = {}) {
    if (typeof key !== 'string' || !GROUP_KEYS.includes(key)) {
      throw new TypeError('Unknown directory group')
    }
    return members(await this.#get(request, `/internal/v1/directory/groups/${key}/members`, requestId))
  }

  async #get(request, path, requestId) {
    // Validate before any I/O: an invalid ID must not even trigger an exchange.
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) {
      throw new TypeError('Invalid request ID')
    }
    // The authenticating instance decides; AuthError and AuthUnavailable pass
    // unchanged. The token stays a local variable.
    const token = await this.#auth.exchange(request, TARGET)
    try {
      return await this.#request(path, requestId, token)
    } catch (error) {
      if (error instanceof DirectoryRejected && (error.status === 401 || error.status === 403)) {
        // ADR-0003: drop exactly this grant, synchronously; no retry, no logout.
        this.#auth.discardExchange(request, TARGET, token)
      }
      if (error instanceof DirectoryError) throw error
      // ASI-016: fetch/stream errors may carry URLs, headers or bodies.
      throw new DirectoryUnavailable()
    }
  }

  async #request(path, requestId, token) {
    const controller = new AbortController()
    let timer
    // One budget for headers and body. Racing also covers a fetch that
    // ignores the signal; nothing here awaits a possibly hanging cancel().
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new DirectoryUnavailable())
      }, TIMEOUT_MS)
    })
    try {
      // Race the whole operation once: racing each read would retain a handler
      // on the pending timeout for every tiny chunk until the request ends.
      return await Promise.race([this.#read(path, requestId, token, controller.signal), expired])
    } finally {
      clearTimeout(timer)
    }
  }

  async #read(path, requestId, token, signal) {
    const response = await this.#fetch(this.#origin + path, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        'x-request-id': requestId,
        accept: 'application/json',
        'accept-encoding': 'identity',
      },
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal,
    })
    let reader
    const close = () => {
      // A stalled peer must not delay a timeout or grant invalidation (AP-10).
      const closing = reader ? reader.cancel() : response?.body?.cancel?.()
      closing?.catch(() => {})
    }
    signal.addEventListener('abort', close, { once: true })
    try {
      // Injected transports can resolve after abort. Close even a late body.
      signal.throwIfAborted()
      const status = response?.status
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        // The error envelope is not read: fixed texts only (ASI-016).
        throw new DirectoryRejected(status)
      }
      const headers = response?.headers
      const length = headers?.get('content-length') ?? null
      const cache = (headers?.get('cache-control') ?? '').split(',').map((v) => v.trim().toLowerCase())
      if (status !== 200 || !JSON_TYPE.test(headers.get('content-type') ?? '') ||
          (headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity' ||
          !cache.includes('no-store') || headers.get('x-request-id') !== requestId ||
          (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) ||
          typeof response.body?.getReader !== 'function') {
        throw new DirectoryUnavailable()
      }
      reader = response.body.getReader()
      // Bound the bytes retained, not just the sum of chunk lengths: views can
      // otherwise keep much larger backing buffers alive (ASI-016).
      const buffer = new ArrayBuffer(0, { maxByteLength: MAX_BYTES })
      const bytes = new Uint8Array(buffer)
      while (true) {
        const { done, value } = await reader.read()
        signal.throwIfAborted()
        if (done) break
        if (!(value instanceof Uint8Array)) throw invalid()
        const offset = bytes.length
        if (offset + value.byteLength > MAX_BYTES) {
          throw new DirectoryUnavailable('Directory response too large')
        }
        buffer.resize(offset + value.byteLength)
        bytes.set(value, offset)
      }
      const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return JSON.parse(body)
    } finally {
      signal.removeEventListener('abort', close)
      close()
      reader?.releaseLock()
    }
  }
}
