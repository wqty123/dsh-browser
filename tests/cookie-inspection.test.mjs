import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyCarrierCookies, inspectCookieMetadata } from '../src/browser-electron/cookie-inspection.ts'

test('cookie metadata inspection counts scope, expiry, secure and path matching without values', () => {
  const nowSeconds = Math.floor(Date.now() / 1000)
  const status = inspectCookieMetadata([
    { domain: 'example.com', path: '/', secure: false, expires: nowSeconds + 3600, name: 'secret-name', value: 'secret-value' },
    { domain: '.example.com', path: '/account', secure: true, name: 'hidden', value: 'hidden-value' },
    { domain: '.example.com', path: '/', secure: false, expires: nowSeconds - 2, name: 'expired', value: 'expired-value' },
    { domain: 'other.test', path: '/', secure: false, name: 'other', value: 'other-value' },
  ], new URL('https://example.com/account/login'))
  assert.equal(status.state, 'cookie-present')
  assert.equal(status.applicable, 2)
  assert.equal(status.matching, 2)
  assert.equal(status.expired, 1)
  assert.equal(status.persistent, 1)
  assert.equal(status.session, 1)
  assert.equal(status.secure, 1)
  assert.equal(JSON.stringify(status).includes('secret'), false)
})

test('cookie metadata inspection treats non-matching secure or path cookies as present but not sent', () => {
  const status = inspectCookieMetadata([
    { domain: 'example.com', path: '/account', secure: true, name: 'hidden', value: 'hidden-value' },
  ], new URL('http://example.com/'))
  assert.equal(status.state, 'cookie-present')
  assert.equal(status.matching, 0)
  assert.equal(classifyCarrierCookies(status).state, 'cookie-not-applicable')
})


test('cookie metadata counts overlapping path and secure blockers plus SameSite sendability evidence', async () => {
  const { assessCookieSignIn } = await import('../src/browser-electron/cookie-inspection.ts')
  const blocked = inspectCookieMetadata([
    { domain: 'example.com', path: '/account', secure: true },
  ], new URL('http://example.com/other'))
  assert.equal(blocked.secureBlocked, 1)
  assert.equal(blocked.pathBlocked, 1)
  assert.deepEqual(assessCookieSignIn(blocked).detail, 'secure-and-path-blocked')
  const sendable = inspectCookieMetadata([
    { domain: 'example.com', path: '/', secure: true, sameSite: 'Strict' },
  ], new URL('https://example.com/'))
  assert.equal(sendable.sameSiteStrict, 1)
  assert.deepEqual(assessCookieSignIn(sendable), {
    state: 'cookies-sendable', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable', detail: 'samesite-dependent',
  })
})

test('cookie sign-in assessment is explicit about evidence and server-side uncertainty', async () => {
  const { assessCookieSignIn } = await import('../src/browser-electron/cookie-inspection.ts')
  const base = { state: 'cookie-none', applicable: 0, matching: 0, expired: 0, session: 0, persistent: 0, secure: 0, secureBlocked: 0, pathBlocked: 0, sameSiteStrict: 0, sameSiteLax: 0 }
  assert.deepEqual(assessCookieSignIn({ ...base, state: 'cookie-present', applicable: 1, matching: 1, session: 1 }), {
    state: 'cookies-sendable', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable',
  })
  assert.deepEqual(assessCookieSignIn({ ...base, state: 'cookie-present', applicable: 1, secure: 1, secureBlocked: 1 }), {
    state: 'cookies-not-sendable', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable', detail: 'secure-blocked',
  })
  assert.deepEqual(assessCookieSignIn(base, { coverage: 'page-url', state: 'cookie-none', status: base }), {
    state: 'no-local-cookies', confidence: 'not-provable', limitation: 'carrier-scope-limited',
  })
  assert.deepEqual(assessCookieSignIn(base, { coverage: 'browser-context', state: 'cookie-present', status: { ...base, state: 'cookie-present', applicable: 1, matching: 1 } }), {
    state: 'guest-missing-carrier-has-cookies', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable',
  })
})
