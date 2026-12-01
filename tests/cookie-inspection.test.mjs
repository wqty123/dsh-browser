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
