import { test } from 'node:test'
import assert from 'node:assert/strict'

import { withTimeout } from '../src/browser-electron/provider-core.ts'

test('an already-aborted operation still observes the command promise', async () => {
  const controller = new AbortController()
  let rejectCommand
  const command = new Promise((_, reject) => { rejectCommand = reject })
  controller.abort(new Error('turn stopped'))
  await assert.rejects(
    withTimeout(command, 1000, controller.signal, 'operation timed out'),
    /turn stopped/,
  )
  rejectCommand(new Error('target closed'))
  await new Promise(resolve => setImmediate(resolve))
})
