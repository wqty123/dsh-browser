import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/tool-browser/index.js'
import { sanitizeUnicodeText, truncateUtf16 } from '../lib/tool-browser/unicode-text.js'
import { BrowserToolError, toBrowserToolError } from '../lib/tool-browser/errors.js'

test('registered tool renderers replace lone surrogates before text enters the transcript', () => {
  const tools = new Map()
  const ctx = {
    tools: { register: tool => { tools.set(tool.name, tool) } },
    systemPrompt: { section: () => undefined },
    effect: () => undefined,
    get: () => undefined,
  }
  apply(ctx, { surface: 'tools' })
  const rendered = tools.get('dsh_browser_console').output.render({}, { entries: [{ level: 'log', text: 'before\ud800after' }] })[0].text
  assert.equal(rendered, '[log] before�after')
})

test('unicode helpers preserve the UTF-16 budget without splitting pairs', () => {
  assert.equal(truncateUtf16(`${'x'.repeat(399)}😀tail`, 400, '…'), `${'x'.repeat(399)}…`)
  assert.equal(truncateUtf16(`${'x'.repeat(399)}😀tail`, 401, '…'), `${'x'.repeat(399)}😀…`)
  assert.equal(sanitizeUnicodeText('\ud83cok\udc00ok😀'), '�ok�ok😀')
})

test('tool error messages are safe before DSH persists them in the transcript', () => {
  const converted = toBrowserToolError(new Error('page text \ud83c failed'))
  assert.ok(converted instanceof BrowserToolError)
  assert.equal(converted.message.includes('page text � failed'), true)
  assert.equal(converted.message.includes('\ud83c'), false)
})
