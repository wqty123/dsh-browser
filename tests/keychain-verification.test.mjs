import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyOperatingSystemKeychains } from '../lib/browser-electron/credential-vault.js'
import { formatKeychainReport } from '../tools/verify-keychain-host.mjs'

test('OS keychain verification reports backend availability without key material', async () => {
  const report = await verifyOperatingSystemKeychains()
  assert.equal(report.platform, process.platform)
  assert.equal(typeof report.available, 'boolean')
  assert.ok(Array.isArray(report.backends))
  for (const backend of report.backends) {
    assert.equal(typeof backend.available, 'boolean')
    if (backend.detail !== undefined) assert.ok(backend.detail.length <= 200)
  }
  const text = formatKeychainReport(report)
  assert.match(text, /os-keychain: (?:un)?available/)
  assert.doesNotMatch(text, /^[A-Za-z0-9+/=]{44}$/m)
})
