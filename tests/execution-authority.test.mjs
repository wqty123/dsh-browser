import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SettingsStore } from '../lib/host/settings-store.js'
import { SettingsExecutionAuthority, executionAuthorityForSettings } from '../lib/compat/execution-authority.js'
import { executionSnapshotFor, withExecutionSnapshot } from '../lib/tool-browser/state.js'
import { DEFAULT_SETTINGS } from '../lib/browser/settings.js'

function fixture(t, body = '{}') {
  const root = fs.mkdtempSync(join(tmpdir(), 'dsh-execution-authority-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'settings.json')
  fs.writeFileSync(file, body)
  return file
}

function authorityFor(store, now = '2026-12-01T00:00:00.000Z') {
  return new SettingsExecutionAuthority({
    settings: () => store.get(),
    capabilityHash: 'capability-test',
    now: () => now,
  })
}

test('execution authority compiles a stable serializable execution snapshot', t => {
  const store = new SettingsStore(fixture(t))
  const authority = authorityFor(store)
  const first = authority.live()

  assert.equal(first.schema, 'dsh.browser.execution/v1')
  assert.equal(first.policy.schema, 'dsh.browser.policy/v1')
  assert.equal(first.preferences.schema, 'dsh.browser.runtime-preferences/v1')
  assert.equal(first.policy.gates.execute, false)
  assert.equal(first.preferences.history.enabled, true)
  assert.equal(first.preferences.delivery.args.file_path, '{path}')
  assert.equal(first.preferences.credentials.keyProtection, 'auto')
  assert.equal(authority.live(), first, 'unchanged inputs reuse the memoized snapshot')

  const roundTrip = JSON.parse(JSON.stringify(first))
  assert.equal(roundTrip.revision, first.revision)
  assert.equal(roundTrip.policy.revision, first.policy.revision)
  assert.equal(roundTrip.preferences.revision, first.preferences.revision)
})

test('revisions are stable across timestamps and react to the right inputs', t => {
  const store = new SettingsStore(fixture(t))
  const first = authorityFor(store, '2026-12-01T00:00:00.000Z').live()
  const later = authorityFor(store, '2026-12-02T00:00:00.000Z').live()
  assert.equal(later.revision, first.revision)
  assert.equal(later.policy.revision, first.policy.revision)
  assert.equal(later.preferences.revision, first.preferences.revision)

  const authority = authorityFor(store)
  store.update({ actions: { allowExecute: true } })
  const gated = authority.live()
  assert.equal(gated.policy.gates.execute, true)
  assert.notEqual(gated.policy.revision, first.policy.revision)
  assert.equal(gated.preferences.revision, first.preferences.revision, 'permission-only changes do not rewrite behavior preferences')
  assert.notEqual(gated.revision, first.revision)

  store.update({ credentials: { keyProtection: 'file-key' } })
  const protectedKeys = authority.live()
  assert.equal(protectedKeys.preferences.credentials.keyProtection, 'file-key')
  assert.notEqual(protectedKeys.preferences.revision, gated.preferences.revision)

  store.update({ ui: { quiet: true } })
  const quiet = authority.live()
  assert.equal(quiet.preferences.ui.quiet, true)
  assert.notEqual(quiet.preferences.revision, gated.preferences.revision)
  assert.notEqual(quiet.revision, gated.revision)
})

test('malformed settings reach the authority through the store as closed gates', t => {
  const store = new SettingsStore(fixture(t, '{broken'))
  const execution = authorityFor(store).live()
  assert.equal(execution.policy.gates.execute, false)
  assert.equal(execution.policy.gates.download, false)
  assert.equal(execution.policy.gates.credentialRead, false)
  assert.equal(execution.policy.gates.credentialWrite, false)
  assert.equal(execution.preferences.network.webFetchAllowPrivateNetwork, false)
})

test('a live capability hash reader changes the execution revision when carrier facts change', t => {
  const store = new SettingsStore(fixture(t))
  let capabilityHash = 'carrier-facts-before'
  const authority = new SettingsExecutionAuthority({
    settings: () => store.get(),
    capabilityHash: () => capabilityHash,
    now: () => '2026-12-01T00:00:00.000Z',
  })
  const before = authority.live()
  assert.equal(authority.live(), before)
  capabilityHash = 'carrier-facts-after'
  const after = authority.live()
  assert.notEqual(after, before)
  assert.notEqual(after.revision, before.revision)
  assert.notEqual(after.policy.revision, before.policy.revision)
})

test('an invocation snapshot is explicit and stable while live execution observes operator changes', t => {
  const store = new SettingsStore(fixture(t))
  const authority = authorityFor(store)
  const started = authority.live()
  const exec = withExecutionSnapshot({ agent: { id: 'task' } }, started)
  store.update({ ui: { quiet: true } })
  assert.equal(executionSnapshotFor(exec, authority), started, 'the running invocation keeps its captured preferences')
  assert.notEqual(authority.live(), started, 'live execution still observes the changed settings')
  assert.equal(authority.live().preferences.ui.quiet, true)
  assert.equal(executionSnapshotFor({}, authority).preferences.ui.quiet, true, 'a caller without an invocation snapshot reads live policy')
})

test('runtime preferences carry web-fetch network controls immutably', () => {
  const authority = executionAuthorityForSettings(() => ({
    ...DEFAULT_SETTINGS,
    network: { webFetchAllowPrivateNetwork: true, webFetchProxyUrl: 'http://proxy.example:8080' },
  }))
  const preferences = authority.live().preferences
  assert.equal(preferences.network.webFetchAllowPrivateNetwork, true)
  assert.equal(preferences.network.webFetchProxyUrl, 'http://proxy.example:8080')
  assert.equal(Object.isFrozen(preferences.network), true)
})
