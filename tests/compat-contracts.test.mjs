import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { COMPAT_SCHEMA, POLICY_SCHEMA } from '../src/compat/contracts.ts'

const evidence = [{ source: 'test', confidence: 'verified', detail: 'fixture' }]
const host = {
  schema: COMPAT_SCHEMA,
  kind: 'web',
  os: 'linux',
  patch: { allowed: false, surface: 'none', reasonCode: 'host-patch-unavailable' },
  evidence,
}

test('compatibility contracts survive JSON round trips without widening', () => {
  const fact = { status: 'unknown', limitations: ['not-probed'], evidence }
  const inventory = {
    schema: COMPAT_SCHEMA,
    host,
    carriers: { sidebar: {}, webPanel: { panel: fact }, chrome: {}, edge: {}, electron: {} },
    protocols: { childTabs: { version: 1, modes: ['url-only', 'native-opener'] } },
    generatedAt: '2026-01-01T00:00:00.000Z',
    cacheKey: 'fixture',
  }
  const decision = {
    schema: COMPAT_SCHEMA,
    feature: 'browser.observe',
    status: 'unavailable',
    reasonCode: 'carrier-capability-unavailable',
    messageKey: 'compat.error.carrierCapability',
    userAction: 'choose-chrome',
    fallback: { feature: 'panel.navigate', carrier: 'webPanel', automatic: false },
    evidence,
  }
  const policy = {
    schema: POLICY_SCHEMA,
    revision: 'rev',
    settingsHash: 'settings',
    capabilityHash: 'capability',
    gates: { execute: false, download: false, credentialRead: false, credentialWrite: false, remoteView: false, history: true },
    browser: { channel: 'chrome', headless: 'auto', systemProfile: 'plugin', quiet: true },
    createdAt: '2026-01-01T00:00:00.000Z',
  }
  for (const value of [inventory, decision, policy]) assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
  assert.equal(decision.fallback.automatic, false, 'fallbacks must be explicit by default')
})

test('contract module remains dependency-free', () => {
  const source = readFileSync(new URL('../src/compat/contracts.ts', import.meta.url), 'utf8')
  assert.equal(/^import\s/m.test(source), false, 'contracts must not import implementation modules')
})
