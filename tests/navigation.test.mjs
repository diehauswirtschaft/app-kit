import { test } from 'node:test'
import assert from 'node:assert/strict'
import { portalHref, entryForOrigin, capturePortalEntry, initials, avatarPath, logoutForm, profileLinkHref } from '../src/app_kit/assets/navigation.js'
test('avatar paths stay on the app origin and contain no query or fragment', () => {
  assert.equal(avatarPath('/profile/avatar.webp'), '/profile/avatar.webp')
  for (const path of [null, '', '//other.invalid/image', '/\\other.invalid/image', '/%2fother.invalid', 'https://other.invalid/a', '/a?key=x', '/a#fragment', 'data:image/png,abc']) assert.equal(avatarPath(path), null)
})
function storage() {
  const data = new Map()
  return { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key), data }
}
test('only fixed portal destinations, never arbitrary return URLs', () => {
  assert.equal(portalHref('start'), 'https://start.dhw.wien/')
  assert.equal(portalHref('staging'), 'https://start-staging.dhw.wien/')
  assert.equal(entryForOrigin('https://start.dhw.wien'), 'start')
  assert.equal(entryForOrigin('https://start-staging.dhw.wien/'), 'staging')
  assert.equal(entryForOrigin('https://start.dhw.wien.attacker.test'), null)
})
test('only a UI word survives the IdP roundtrip in this tab', () => {
  const tab = storage()
  assert.equal(capturePortalEntry(new URL('https://app.example/?entry=start'), tab), 'https://start.dhw.wien/')
  assert.deepEqual([...tab.data.values()], ['start'])
  assert.equal(capturePortalEntry(new URL('https://app.example/auth/callback'), tab), 'https://start.dhw.wien/')
  assert.equal(capturePortalEntry(new URL('https://app.example/'), storage()), null)
  assert.equal(capturePortalEntry(new URL('https://app.example/?entry=start&entry=staging'), tab), null)
  assert.equal(tab.data.size, 0)
})
test('storage-disabled browsers keep authentication independent', () => {
  const blocked = { getItem() { throw Error('unavailable') }, setItem() { throw Error('unavailable') } }
  assert.equal(capturePortalEntry(new URL('https://app.example/?entry=start'), blocked), 'https://start.dhw.wien/')
  assert.equal(capturePortalEntry(new URL('https://app.example/'), blocked), null)
  assert.equal(initials('Erika Musterfrau'), 'EM')
})

test('profile link is optional and stays on the same origin', () => {
  assert.equal(profileLinkHref('/profil'), '/profil')
  assert.equal(profileLinkHref(null), null)
  assert.equal(profileLinkHref('//example.invalid/profil'), null)
  assert.equal(profileLinkHref('/a/../profil'), null)
})

test('logout form posts locally and carries only string fields', () => {
  assert.deepEqual(logoutForm(), { action: '/auth/logout', fields: [] })
  assert.deepEqual(logoutForm('/auth/signout', { csrfToken: 'abc', callbackUrl: '/' }), {
    action: '/auth/signout',
    fields: [{ name: 'csrfToken', value: 'abc' }, { name: 'callbackUrl', value: '/' }],
  })
  assert.equal(logoutForm('https://example.invalid/logout').action, '/auth/logout')
  assert.equal(logoutForm('/auth/signout?x=1').action, '/auth/logout')
  assert.deepEqual(logoutForm('/auth/signout', { 'bad name': 'x', '"><x': 'y', n: 1, o: {} }).fields, [])
})
