import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { probeElectronAutomation } from '../lib/browser-electron/compatibility-probes.js'

function fixture(t, body) {
  const root = mkdtempSync(join(tmpdir(), 'dsh electron automation probe '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const executable = join(root, process.platform === 'win32' ? 'electron.cmd' : 'electron')
  writeFileSync(executable, body)
  chmodSync(executable, 0o755)
  const previous = process.env.ELECTRON_PATH
  const previousRunAsNode = process.env.ELECTRON_RUN_AS_NODE
  process.env.ELECTRON_PATH = executable
  process.env.ELECTRON_RUN_AS_NODE = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.ELECTRON_PATH
    else process.env.ELECTRON_PATH = previous
    if (previousRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = previousRunAsNode
  })
  return executable
}

test('the electron automation probe accepts a bounded successful version probe without inheriting node mode', t => {
  fixture(t, '#!/bin/sh\ntest -z "$ELECTRON_RUN_AS_NODE" || exit 17\necho v44.10.0\n')
  assert.equal(probeElectronAutomation(), true)
})

test('the electron automation probe refuses a binary that cannot answer or answers the wrong shape', t => {
  fixture(t, '#!/bin/sh\nexit 23\n')
  assert.equal(probeElectronAutomation(), false)
})
