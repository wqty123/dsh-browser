// Regression for issue #524: a host that cannot resolve a package must surface the
// diagnostic as a host-start failure, not a wedged guest / install-bridge quarantine.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { RemoteElectronViewHost } from '../lib/browser-electron/remote-host.js'
import { READY_TIMEOUT_MS } from '../lib/browser-electron/remote-child-client.js'
import { BrowserToolError, toBrowserToolError } from '../lib/tool-browser/errors.js'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-host-start-classification-'))

test('ERR_MODULE_NOT_FOUND is reported as a host start failure instead of guest quarantine', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/missing-module-host-child.mjs', import.meta.url))
  const host = new RemoteElectronViewHost(fixture, process.execPath)
  const view = host.createView()
  const started = Date.now()
  let error
  try {
    await view.sendCommand('Runtime.evaluate', { expression: '1' })
  } catch (failure) {
    error = failure
  } finally {
    host.dispose()
  }
  assert.ok(error, 'a missing package must fail the host')
  assert.ok(Date.now() - started < READY_TIMEOUT_MS, 'the failure must be detected from stderr, not wait out the readiness timeout')
  assert.match(error.message, /ERR_MODULE_NOT_FOUND/)
  assert.match(error.message, /@deepseek-ai\/dsh-error/)
  assert.equal(error.code, 'BROWSER_HOST_START_FAILED')
  assert.doesNotMatch(error.message, /guest stopped acknowledging|quarantined/i)

  const converted = toBrowserToolError(error)
  assert.ok(converted instanceof BrowserToolError)
  assert.equal(converted.code, 'BROWSER_HOST_START_FAILED')
  assert.match(converted.message, /ERR_MODULE_NOT_FOUND/)
  const marker = '\nerrorEvidence='
  const evidence = JSON.parse(converted.message.slice(converted.message.indexOf(marker) + marker.length))
  assert.notEqual(evidence.recovery, 'user action required: install-bridge')
  assert.notEqual(converted.reasonCode, 'guest-quarantined')
})
