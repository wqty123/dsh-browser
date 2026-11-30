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
    nativeViews: { present: true, persistentSession: true },
    childTabs: { version: 2 },
  })
  assert.equal(result.status, 0, result.stderr)
  const out = JSON.parse(result.stdout)
  assert.equal(out.schema, 'dsh.browser.conformance/v1')
  assert.equal(out.level, 'full-sidebar-automation')
  assert.equal(out.ok, true)
  assert.deepEqual(out.missing.methods, [])
  assert.deepEqual(out.missing.protocols, [])
  assert.ok(out.missing.errorCodes.includes('BROWSER_NATIVE_CHILD_UNAVAILABLE'))
  assert.equal(out.decisions['sidebar.childTabs'].status, 'available')
  assert.equal(out.decisions['maintenance.patch'].status, 'unavailable')
})

test('compat-conformance names missing methods and fails nonconforming shells', () => {
  const result = run({ browserBridge: { methods: ['acquire'] } })
  assert.equal(result.status, 1)
  const out = JSON.parse(result.stdout)
  assert.equal(out.level, 'nonconformant')
  assert.deepEqual(out.missing.methods, ['release', 'onOpenRequested'])
  assert.deepEqual(out.missing.protocols, ['nativeViews', 'childTabs'])
})
