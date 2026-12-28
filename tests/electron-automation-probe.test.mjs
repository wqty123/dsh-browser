import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { probeElectronAutomation } from '../lib/browser-electron/compatibility-probes.js'

function fixture(t, accepts) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-electron-automation-probe-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const previousPath = process.env.ELECTRON_PATH
  const previousRunAsNode = process.env.ELECTRON_RUN_AS_NODE
  let spawned
  if (process.platform === 'win32') {
    // A .cmd file cannot be spawned without a shell, so it can never behave like an Electron
    // executable on Windows. Exercise the real probe with the spy on its built-in spawnSync
    // boundary: check that it passes the explicit executable, a bounded timeout and an
    // environment with ELECTRON_RUN_AS_NODE removed. This is the part that prevents Electron
    // from interpreting the probe as Node on Windows. POSIX below keeps the real subprocess.
    const originalSpawnSync = childProcess.spawnSync
    childProcess.spawnSync = (command, args, options) => {
      spawned = { command, args, options }
      return accepts ? { status: 0, stdout: 'v44.10.0\n', stderr: '' } : { status: 23, stdout: '', stderr: '' }
    }
    syncBuiltinESMExports()
    t.after(() => { childProcess.spawnSync = originalSpawnSync; syncBuiltinESMExports() })
    process.env.ELECTRON_PATH = process.execPath
  } else {
    const executable = join(root, 'electron')
    writeFileSync(executable, accepts ? '#!/bin/sh\ntest -z "$ELECTRON_RUN_AS_NODE" || exit 17\necho v44.10.0\n' : '#!/bin/sh\nexit 23\n')
    chmodSync(executable, 0o755)
    process.env.ELECTRON_PATH = executable
  }
  process.env.ELECTRON_RUN_AS_NODE = '1'
  t.after(() => {
    if (previousPath === undefined) delete process.env.ELECTRON_PATH
    else process.env.ELECTRON_PATH = previousPath
    if (previousRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = previousRunAsNode
  })
  return () => spawned
}

test('the electron automation probe accepts a bounded successful version probe without inheriting node mode', t => {
  const spawned = fixture(t, true)
  assert.equal(probeElectronAutomation(), true)
  if (process.platform === 'win32') {
    const call = spawned()
    assert.equal(call.command, process.env.ELECTRON_PATH, 'the explicit executable is probed')
    assert.deepEqual(call.args, ['--version'])
    assert.equal(call.options.timeout, 3_000, 'the probe stays bounded')
    assert.equal(call.options.windowsHide, true)
    assert.equal(Object.hasOwn(call.options.env, 'ELECTRON_RUN_AS_NODE'), false, 'node mode is not inherited')
  }
})

test('the electron automation probe refuses a binary that cannot answer or answers the wrong shape', t => {
  const spawned = fixture(t, false)
  assert.equal(probeElectronAutomation(), false)
  if (process.platform === 'win32') {
    const call = spawned()
    assert.equal(call.command, process.env.ELECTRON_PATH)
    assert.deepEqual(call.args, ['--version'])
    assert.equal(Object.hasOwn(call.options.env, 'ELECTRON_RUN_AS_NODE'), false)
  }
})
