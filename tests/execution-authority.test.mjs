import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SettingsStore } from '../lib/browser-electron/settings-store.js'
import { runWithExecutionSnapshot, SettingsExecutionAuthority } from '../lib/compat/execution-authority.js'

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
  const first = authority.current()

  assert.equal(first.schema, 'dsh.browser.execution/v1')
  assert.equal(first.policy.schema, 'dsh.browser.policy/v1')
  assert.equal(first.preferences.schema, 'dsh.browser.runtime-preferences/v1')
  assert.equal(first.policy.gates.execute, true)
  assert.equal(first.preferences.history.enabled, true)
  assert.equal(first.preferences.delivery.args.file_path, '{path}')
  assert.equal(authority.current(), first, 'unchanged inputs reuse the memoized snapshot')

  const roundTrip = JSON.parse(JSON.stringify(first))
  assert.equal(roundTrip.revision, first.revision)
  assert.equal(roundTrip.policy.revision, first.policy.revision)
  assert.equal(roundTrip.preferences.revision, first.preferences.revision)
})

test('revisions are stable across timestamps and react to the right inputs', t => {
  const store = new SettingsStore(fixture(t))
  const first = authorityFor(store, '2026-12-01T00:00:00.000Z').current()
  const later = authorityFor(store, '2026-12-02T00:00:00.000Z').current()
  assert.equal(later.revision, first.revision)
  assert.equal(later.policy.revision, first.policy.revision)
  assert.equal(later.preferences.revision, first.preferences.revision)

  const authority = authorityFor(store)
  store.update({ actions: { allowExecute: false } })
  const gated = authority.current()
  assert.equal(gated.policy.gates.execute, false)
  assert.notEqual(gated.policy.revision, first.policy.revision)
  assert.equal(gated.preferences.revision, first.preferences.revision, 'permission-only changes do not rewrite behavior preferences')
  assert.notEqual(gated.revision, first.revision)

  store.update({ ui: { quiet: true } })
  const quiet = authority.current()
  assert.equal(quiet.preferences.ui.quiet, true)
  assert.notEqual(quiet.preferences.revision, gated.preferences.revision)
  assert.notEqual(quiet.revision, gated.revision)
})

test('malformed settings reach the authority through the store as closed gates', t => {
  const store = new SettingsStore(fixture(t, '{broken'))
  const execution = authorityFor(store).current()
  assert.equal(execution.policy.gates.execute, false)
  assert.equal(execution.policy.gates.download, false)
  assert.equal(execution.policy.gates.credentialRead, false)
  assert.equal(execution.policy.gates.credentialWrite, false)
})

test('an invocation snapshot is stable while live execution still observes operator changes', t => {
  const store = new SettingsStore(fixture(t))
  const authority = authorityFor(store)
  const started = authority.current()
  runWithExecutionSnapshot(started, () => {
    store.update({ ui: { quiet: true } })
    assert.equal(authority.current(), started, 'the running invocation keeps its captured preferences')
    assert.notEqual(authority.live(), started, 'live execution still observes the changed settings')
    assert.equal(authority.live().preferences.ui.quiet, true)
  })
  assert.equal(authority.current().preferences.ui.quiet, true, 'the next invocation uses the updated snapshot')
})
