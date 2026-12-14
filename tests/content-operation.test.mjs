import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { makeHost } from './helpers/provider-host.mjs'

test('content projection uses the fixed operation port with caller caps', async () => {
  let lastExpr = ''
  const host = makeHost({
    evaluate: (_method, params) => {
      const expression = params.expression || ''
      // The closed-shadow probe also evaluates in the page; the extraction script is the
      // one carrying the caller's selector and caps.
      if (expression.includes('__dshQuery')) lastExpr = expression
      return { result: { value: { ok: true, content: '# Title', truncated: false } } }
    },
  })
  const p = new ElectronBrowserProvider(host)
  const sid = await p.open()
  const result = await p.pageOperation(sid, {
    operation: 'content', format: 'markdown', selector: '#main', maxChars: 123, timeoutMs: 1_000,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { content: '# Title', truncated: false })
  assert.match(lastExpr, /__dshQuery\(\"#main\"\)/)
  assert.match(lastExpr, /const fmt = "markdown"/)
  assert.match(lastExpr, /content\.length > 123/)
  await p.close(sid)
})
