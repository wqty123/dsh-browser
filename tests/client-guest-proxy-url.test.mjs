import test from 'node:test'
import assert from 'node:assert/strict'
import { GUEST_ROUTE } from '../assets/browser-policy.mjs'
import { isGuestProxyUrl } from '../src/client/browser/guest-proxy-url.ts'

test('only an exact same-origin guest route is treated as already proxied', () => {
  const origin = 'http://dsh.test'
  assert.equal(isGuestProxyUrl(`${origin}${GUEST_ROUTE}?u=https%3A%2F%2Fexample.test%2F`, origin, GUEST_ROUTE), true)
  assert.equal(isGuestProxyUrl(`https://evil.test/path?next=${GUEST_ROUTE}`, origin, GUEST_ROUTE), false)
  assert.equal(isGuestProxyUrl(`${origin}${GUEST_ROUTE}x?u=https%3A%2F%2Fexample.test%2F`, origin, GUEST_ROUTE), false)
  assert.equal(isGuestProxyUrl(`http://evil.test${GUEST_ROUTE}?u=x`, origin, GUEST_ROUTE), false)
})
