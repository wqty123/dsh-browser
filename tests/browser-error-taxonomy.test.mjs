import { test } from 'node:test'
import assert from 'node:assert/strict'

import { BrowserToolError, browserErrorTaxonomy, toBrowserToolError } from '../lib/tool-browser/errors.js'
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


test('unregistered operational codes stay stable and the generic fallback stays classified', () => {
  const operational = new BrowserToolError('timed out', 'BROWSER_EXECUTE_TIMEOUT')
  assert.equal(operational.code, 'BROWSER_EXECUTE_TIMEOUT')
  assert.equal(operational.reasonCode, undefined)

  const fallback = toBrowserToolError(new TypeError('page closed'))
  assert.equal(fallback.code, 'BROWSER_TOOL_FAILED')
  assert.equal(fallback.reasonCode, 'tool-failed')
  assert.equal(fallback.userAction, 'retry')
})

test('taxonomy codes are unique and include every tool-thrown compatibility gate', () => {
  const codes = BROWSER_ERROR_TAXONOMY.map(entry => entry.code)
  assert.equal(new Set(codes).size, codes.length)
  for (const code of ['BROWSER_EXECUTE_DISABLED', 'BROWSER_DOWNLOAD_DISABLED', 'BROWSER_AUTH_DISABLED', 'BROWSER_AUTH_WRITE_DISABLED', 'BROWSER_CREDENTIAL_HANDLE_INVALID']) {
    assert.ok(browserErrorTaxonomy(code), code)
  }
})
