import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('native floating cards wake from hidden, preserve address state and release renderers', {
  skip: !process.env.DSH_TEST_ELECTRON && 'set DSH_TEST_ELECTRON to an Electron executable',
}, async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-toolbar-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { stdout, stderr } = await promisify(execFile)(process.env.DSH_TEST_ELECTRON, [
    '--no-sandbox', fileURLToPath(new URL('./fixtures/toolbar-native.cjs', import.meta.url)),
  ], { timeout: 30000, env: { ...process.env, DSH_HOME: home } })
  assert.match(stdout, /NATIVE_TOOLBAR_OK/, stdout + '\n' + stderr)
})
