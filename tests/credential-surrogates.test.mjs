import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CredentialSurrogateStore, CREDENTIAL_SURROGATE_SCHEMA } from '../lib/browser/credentials.js'

const cookies = [{ name: 'session', value: 'SECRET-VALUE', domain: 'example.test', path: '/', url: 'https://example.test/' }]

test('credential export returns only an opaque expiring handle and no cookie material', () => {
  const store = new CredentialSurrogateStore()
  const exported = store.export(cookies, { now: 1000, ttlMs: 5000 })
  assert.equal(exported.schema, CREDENTIAL_SURROGATE_SCHEMA)
  assert.match(exported.credentialHandle, /^dsh-credential:v1:/)
  assert.equal(exported.cookieCount, 1)
  assert.equal(exported.revocable, true)
  assert.equal(exported.expiresAt, new Date(6000).toISOString())
  const serialized = JSON.stringify(exported)
  assert.equal(serialized.includes('SECRET-VALUE'), false)
  assert.equal(serialized.includes('session'), false)
})

test('credential handles restore browser-internal cookies, expire, and can be revoked', () => {
  const store = new CredentialSurrogateStore()
  const exported = store.export(cookies, { now: 1000, ttlMs: 5000 })
  assert.deepEqual(store.resolve(exported.credentialHandle, 5999), cookies)
  assert.throws(() => store.resolve(exported.credentialHandle, 6000), /unknown, revoked, or expired/)

  const second = store.export(cookies, { now: 1000, ttlMs: 5000 })
  assert.equal(store.revoke(second.credentialHandle, 2000), true)
  assert.throws(() => store.resolve(second.credentialHandle, 2001), /unknown, revoked, or expired/)
})
