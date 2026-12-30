/** Shared server-side OAuth transport; the caller must pin the provider endpoint (AP-01). */
export class AuthError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AuthError'
  }
}

export class AuthUnavailable extends AuthError {
  constructor(message) {
    super(message)
    this.name = 'AuthUnavailable'
  }
}

export async function providerJson(fetcher, url, init, { rejectClientError = false, exchangeSignal } = {}) {
  // ADR-0003 gives an exchange a smaller body limit and a single time budget
  // shared with discovery and signature verification. Login limits stay separate.
  const limit = exchangeSignal ? 65_536 : 131_072
  const signal = exchangeSignal ?? AbortSignal.timeout(8000)
  let response
  try {
    signal.throwIfAborted()
    response = await fetcher(url, {
      ...init,
      redirect: exchangeSignal ? 'error' : 'manual',
      signal,
      headers: { 'Accept-Encoding': 'identity', ...(init.headers ?? {}) },
    })
  } catch {
    throw new AuthUnavailable('Identity provider unavailable')
  }
  if (response.status !== 200) {
    // ASI-016: never include upstream diagnostics, tokens or client details.
    await response.body?.cancel().catch(() => {})
    if (rejectClientError && (response.status === 400 || response.status === 401 ||
        (exchangeSignal && response.status === 403))) {
      throw new AuthError('Identity provider rejected token request')
    }
    throw new AuthUnavailable('Identity provider unavailable')
  }
  if (exchangeSignal) {
    const length = response.headers.get('content-length')
    const mime = response.headers.get('content-type') ?? ''
    if (!/^application\/(?:[a-z0-9.+-]+\+)?json(?:;|$)/i.test(mime) ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) ||
        !response.body?.getReader) {
      await response.body?.cancel().catch(() => {})
      throw new AuthUnavailable('Invalid exchange response')
    }
  }
  let bytes
  try {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader()
      const chunks = []
      let total = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > limit) {
          await reader.cancel().catch(() => {})
          throw new AuthUnavailable('Identity response too large')
        }
        chunks.push(value)
      }
      bytes = Buffer.concat(chunks, total)
    } else {
      const buffer = new Uint8Array(await response.arrayBuffer())
      if (buffer.byteLength > limit) throw new AuthUnavailable('Identity response too large')
      bytes = buffer
    }
  } catch (error) {
    if (error instanceof AuthError) throw error
    throw new AuthUnavailable('Identity provider unavailable')
  }
  let parsed
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new AuthUnavailable('Invalid identity response')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AuthUnavailable('Invalid identity response')
  }
  return parsed
}
