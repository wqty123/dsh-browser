import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BrowserToolError, browserErrorTaxonomy, codedError, toBrowserToolError } from '../lib/tool-browser/errors.js'
import { BROWSER_ERROR_TAXONOMY } from '../lib/compat/error-codes.js'
import { BrowserError } from '../lib/browser/types.js'

test('browser tool errors carry taxonomy metadata for registered codes', () => {
  const error = new BrowserToolError('scripts disabled', 'BROWSER_EXECUTE_DISABLED')
  assert.equal(error.reasonCode, 'execute-gate-off')
  assert.equal(error.messageKey, 'compat.error.executeDisabled')
  assert.equal(error.userAction, 'enable-execute')

  const wrapped = toBrowserToolError(Object.assign(new Error('bad handle'), { code: 'BROWSER_CREDENTIAL_HANDLE_INVALID' }))
  assert.equal(wrapped.reasonCode, 'credential-handle-invalid')
  assert.equal(wrapped.messageKey, 'compat.error.credentialHandleInvalid')
  assert.equal(wrapped.userAction, 'retry')
})
test('provider browser errors are wrapped once so registered compatibility metadata is not dropped', () => {
  const providerError = new BrowserError('scripts disabled', 'BROWSER_EXECUTE_DISABLED')
  const converted = toBrowserToolError(providerError)
  assert.ok(converted instanceof BrowserToolError)
  assert.equal(converted.code, 'BROWSER_EXECUTE_DISABLED')
  assert.equal(converted.reasonCode, 'execute-gate-off')
  assert.equal(converted.userAction, 'enable-execute')
  assert.equal(converted.cause, providerError)
  assert.equal(toBrowserToolError(converted), converted)
})


test('operational codes carry taxonomy metadata and the generic fallback stays classified', () => {
  const operational = new BrowserToolError('timed out', 'BROWSER_EXECUTE_TIMEOUT')
  assert.equal(operational.code, 'BROWSER_EXECUTE_TIMEOUT')
  assert.equal(operational.reasonCode, 'execute-timeout')
  assert.equal(operational.userAction, 'retry')

  const fallback = toBrowserToolError(new TypeError('page closed'))
  assert.equal(fallback.code, 'BROWSER_TOOL_FAILED')
  assert.equal(fallback.reasonCode, 'tool-failed')
  assert.equal(fallback.userAction, 'retry')
})


test('fetch-lane coded errors keep their stable machine code through tool conversion', () => {
  const original = codedError('web_fetch:too_large: body exceeds maxBytes 5', 'BROWSER_WEB_FETCH_TOO_LARGE', 'too_large')
  const converted = toBrowserToolError(original)
  assert.ok(converted instanceof BrowserToolError)
  assert.equal(converted.code, 'BROWSER_WEB_FETCH_TOO_LARGE')
  assert.ok(converted.message.startsWith(`${original.message}\nerrorEvidence=`))
  const evidence = JSON.parse(converted.message.slice(converted.message.indexOf('errorEvidence=') + 'errorEvidence='.length))
  assert.equal(evidence.errorClass, 'too_large')
  assert.equal(evidence.retryable, false)
  assert.equal(converted.cause, original)
})

test('a quarantined guest points at transient recovery, never a bridge reinstall', () => {
  const entry = browserErrorTaxonomy('BROWSER_GUEST_QUARANTINED')
  assert.equal(entry?.reasonCode, 'guest-quarantined')
  assert.equal(entry?.userAction, 'retry', 'quarantine is transient: retry, close the tab, or reset the session')
  assert.equal(new BrowserToolError('quarantined', 'BROWSER_GUEST_QUARANTINED').userAction, 'retry')
})

test('taxonomy codes are unique and include every tool-thrown compatibility gate', () => {
  const codes = BROWSER_ERROR_TAXONOMY.map(entry => entry.code)
  assert.equal(new Set(codes).size, codes.length)
  for (const code of ['BROWSER_EXECUTE_DISABLED', 'BROWSER_DOWNLOAD_DISABLED', 'BROWSER_AUTH_DISABLED', 'BROWSER_AUTH_WRITE_DISABLED', 'BROWSER_CREDENTIAL_HANDLE_INVALID']) {
    assert.ok(browserErrorTaxonomy(code), code)
  }
  const hostStart = browserErrorTaxonomy('BROWSER_HOST_START_FAILED')
  assert.equal(hostStart?.reasonCode, 'host-start-failed')
  assert.notEqual(hostStart?.userAction, 'install-bridge')
})


test('every error-shaped browser code in source is registered in the taxonomy', () => {
  const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/u, '')
  const files = []
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.ts$/u.test(entry.name)) files.push(path)
    }
  }
  walk(join(root, 'src'))
  const errorShape = /^BROWSER_.*(?:FAILED|TIMEOUT|BLOCKED|UNAVAILABLE|UNKNOWN|INVALID|STALE|MISMATCH|OUTDATED|DISABLED|UNSUPPORTED|PENDING|CANCELLED|SUPERSEDED|QUARANTINED|CLOSED|UNACKNOWLEDGED|AMBIGUOUS|MISSING|NO_FOCUS|COORDINATES|NOT_FOUND|NOT_PRESENTED|NOT_REPLAYABLE)$/u
  const found = new Set()
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(/\bBROWSER_[A-Z0-9_]+\b/gu)) {
      if (errorShape.test(match[0])) found.add(match[0])
    }
  }
  assert.deepEqual([...found].filter(code => browserErrorTaxonomy(code) === undefined).sort(), [])
})
