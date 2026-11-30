import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

function run(input) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-compat-conformance-'))
  const file = join(dir, 'shell.json')
  writeFileSync(file, JSON.stringify(input))
  return spawnSync(process.execPath, ['scripts/compat-conformance.mjs', file], { encoding: 'utf8', timeout: 20_000 })
}

test('compat-conformance reports a full community shell as machine-readable JSON', () => {
  const result = run({
    browserBridge: { methods: ['acquire', 'release', 'onOpenRequested'], persistentSession: true },
    nativeViews: { present: true, methods: ['acquire', 'attach', 'command', 'onState', 'release'], persistentSession: true },
    childTabs: { version: 2, methods: ['registerOwner', 'onCreated', 'onClosed', 'adopt'] },
  })
  assert.equal(result.status, 0, result.stderr)
  const out = JSON.parse(result.stdout)
  assert.equal(out.schema, 'dsh.browser.conformance/v1')
  assert.equal(out.level, 'full-sidebar-automation')
  assert.equal(out.ok, true)
  assert.deepEqual(out.missing.methods, { browserBridge: [], nativeViews: [], childTabs: [] })
  assert.deepEqual(out.missing.protocols, [])
  assert.ok(out.missing.errorCodes.includes('BROWSER_NATIVE_CHILD_UNAVAILABLE'))
  assert.equal(out.decisions['sidebar.childTabs'].status, 'available')
  assert.equal(typeof out.decisions['sidebar.childTabs'].reasonCode, 'string')
  assert.equal(out.decisions['maintenance.patch'].status, 'unavailable')
})

test('compat-conformance names missing methods and fails nonconforming shells', () => {
  const result = run({ browserBridge: { methods: ['acquire'] } })
  assert.equal(result.status, 1)
  const out = JSON.parse(result.stdout)
  assert.equal(out.level, 'nonconformant')
  assert.deepEqual(out.missing.methods.browserBridge, ['release', 'onOpenRequested'])
  assert.deepEqual(out.missing.protocols, ['nativeViews', 'childTabs'])
})

test('compat-conformance does not certify incomplete native or child method surfaces', () => {
  const result = run({
    browserBridge: { methods: ['acquire', 'release', 'onOpenRequested'] },
    nativeViews: { present: true, methods: ['acquire', 'release'] },
    childTabs: { version: 2, methods: ['registerOwner', 'onCreated', 'onClosed', 'adopt'] },
  })
  assert.equal(result.status, 1)
  const out = JSON.parse(result.stdout)
  assert.equal(out.level, 'nonconformant')
  assert.deepEqual(out.missing.methods.nativeViews, ['attach', 'command', 'onState'])
  assert.equal(out.decisions['sidebar.nativeViews'].status, 'unavailable')
})

test('compat decisions do not call sidebar acquisition available without acquire', () => {
  const result = run({ browserBridge: { methods: ['release', 'onOpenRequested'] } })
  assert.equal(result.status, 1)
  const out = JSON.parse(result.stdout)
  assert.equal(out.decisions['sidebar.acquire'].status, 'unavailable')
  assert.equal(typeof out.decisions['sidebar.acquire'].reasonCode, 'string')
})
