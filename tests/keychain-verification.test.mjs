import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyOperatingSystemKeychains } from '../lib/browser-electron/credential-vault.js'
import { formatKeychainReport, mergeBackendReports } from '../tools/verify-keychain-host.mjs'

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

test('Windows verification does not count a backend the vault never selects', () => {
  const nodeReport = {
    platform: 'win32', available: false, probe: 'node',
    backends: [{ backend: 'windows-dpapi', available: false, detail: 'dpapi failed' }],
  }
  const electronReport = {
    platform: 'win32', electron: '40.0.0', available: true,
    backends: [{ backend: 'electron-safe-storage', available: true }],
  }
  const merged = mergeBackendReports(nodeReport, electronReport)
  assert.equal(merged.available, false)
  assert.deepEqual(merged.backends.map(entry => entry.backend), ['windows-dpapi'])
})
