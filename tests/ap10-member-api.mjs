/**
 * Opt-in AP-10 adapter: the real compiled member-api (AP10_MEMBER_API, an
 * absolute path to a trusted local dist/src) with a synthetic directory source.
 * Real config validation, token verification, authorisation, projection and
 * response headers; only app.inject, never a listening socket or the network.
 *
 * Imported by the Node test, or run as a child of the Python test. Then all
 * test data travels over private stdin/stdout pipes, one JSON line each:
 * first {publicJwk, issuer, clients}, then requests; nothing is logged.
 */

import { randomBytes } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { createLocalJWKSet } from 'jose'

async function modules() {
  const root = process.env.AP10_MEMBER_API
  if (!root || !isAbsolute(root)) throw new Error('AP10_MEMBER_API must be an absolute path')
  const load = (name) => import(pathToFileURL(join(root, name)).href)
  const [app, auth, config, catalog] = await Promise.all(
    ['app.js', 'auth.js', 'config.js', 'catalog.js'].map(load),
  )
  return { buildApp: app.buildApp, JwtVerifier: auth.JwtVerifier, loadConfig: config.loadConfig, catalog }
}

/** Synthetic people: namesakes with distinct IDs, and a committee member without membership. */
function source(catalog) {
  const erikaOne = { keycloakId: 'kc-synthetic-1', givenName: 'Erika', familyName: 'Beispiel' }
  const erikaTwo = { keycloakId: 'kc-synthetic-2', givenName: 'Erika', familyName: 'Beispiel' }
  const outsider = { keycloakId: 'kc-synthetic-3', givenName: 'Max', familyName: 'Muster' }
  const committee = catalog.groupByKey('ag-haus').role
  return {
    async snapshot(roles) {
      return new Map(roles.map((role) => [role,
        role === catalog.MEMBER_ROLE ? [erikaOne, erikaTwo] : role === committee ? [erikaTwo, outsider] : [],
      ]))
    },
    async isReady() {
      return true
    },
  }
}

/** One member-api instance trusting exactly `clients` and the given public JWK. */
export async function memberApi({ publicJwk, issuer, clients }) {
  const { buildApp, JwtVerifier, loadConfig, catalog } = await modules()
  // Random, in-memory only: the "files" are a lookup table, nothing touches disk.
  const files = new Map([
    ['/synthetic/directory-client-secret', randomBytes(32).toString('base64url')],
    ['/synthetic/member-id-key', randomBytes(32).toString('base64url')],
  ])
  const config = loadConfig({
    OIDC_ISSUER: issuer,
    MEMBER_API_CLIENTS: clients.join(','),
    DIRECTORY_CLIENT_ID: 'dhw-directory-reader',
    DIRECTORY_CLIENT_SECRET_FILE: '/synthetic/directory-client-secret',
    MEMBER_ID_KEY_FILE: '/synthetic/member-id-key',
    HOST: '127.0.0.1',
    PORT: '8080',
    LOG_LEVEL: 'error',
  }, (path) => {
    if (!files.has(path)) throw new Error('unknown synthetic file')
    return files.get(path)
  })
  const verifier = new JwtVerifier(config, createLocalJWKSet({ keys: [publicJwk] }))
  const app = buildApp({ config, verifier, source: source(catalog), logger: false })
  await app.ready()
  return {
    async inject({ method, path, headers }) {
      const response = await app.inject({ method, url: path, headers })
      const out = {}
      for (const [name, value] of Object.entries(response.headers)) {
        if (value !== undefined) out[name] = Array.isArray(value) ? value.join(', ') : String(value)
      }
      return { status: response.statusCode, headers: out, body: response.rawPayload }
    },
    close: () => app.close(),
  }
}

/** A fetch for the Node DirectoryClient that hands each request to app.inject. */
export function injectFetch(api, origin) {
  return async (url, init) => {
    const target = new URL(url)
    if (target.origin !== origin) throw new TypeError('unexpected origin')
    const { status, headers, body } = await api.inject({
      method: init.method, path: target.pathname + target.search, headers: init.headers,
    })
    return new Response(body, { status, headers })
  }
}

async function serve() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let api
  try {
    for await (const line of lines) {
      const message = JSON.parse(line)
      if (!api) {
        api = await memberApi(message)
        process.stdout.write('{"ready":true}\n')
        continue
      }
      const { status, headers, body } = await api.inject(message)
      process.stdout.write(`${JSON.stringify({ status, headers, body: body.toString('base64') })}\n`)
    }
  } catch {
    // No raw exception text: it could contain request data (ASI-016).
    process.exitCode = 1
  } finally {
    await api?.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await serve()
