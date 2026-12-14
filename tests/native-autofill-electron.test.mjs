import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'native-autofill.cjs')

test('real Electron native WebContentsView autofill writes profiles and renders the dropdown', {
  skip: !process.env.DSH_TEST_ELECTRON && 'set DSH_TEST_ELECTRON to an Electron executable',
  timeout: 40000,
}, async () => {
  const { stdout, stderr } = await promisify(execFile)(process.env.DSH_TEST_ELECTRON, ['--no-sandbox', fixture], {
    timeout: 35000,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' },
  })
  const line = stdout.split('\n').find(row => row.startsWith('NATIVE_AUTOFILL_RESULT='))
  assert.ok(line, `missing result\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  const result = JSON.parse(line.slice('NATIVE_AUTOFILL_RESULT='.length))
  assert.equal(result.dropdown, true)
  assert.equal(result.mainWorldBinding, 'undefined')
  assert.ok(result.counts.profilePost > 0)
  assert.ok(result.counts.profileGet > 0)
  assert.deepEqual(result.entries, [
    { kind: 'name', value: 'Alice Example' },
    { kind: 'tel', value: '5550100123' },
    { kind: 'email', value: 'alice@example.test' },
  ])
})
