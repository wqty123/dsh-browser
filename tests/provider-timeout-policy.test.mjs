import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { a11yPage, snapshotPage } from '../lib/browser/page-operations.js'
import { makeHost } from './helpers/provider-host.mjs'

test('long page projections pass their operation deadline to the carrier command', async () => {
  const evaluations = []
  const host = makeHost({
    command: async (method, params, options) => {
      if (method === 'Runtime.evaluate') evaluations.push({ expression: String(params.expression ?? ''), options })
      return undefined
    },
  })
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open()
  await provider.openUrl(session, { url: 'https://example.test/' })

  const beforeProjections = Date.now()
  await snapshotPage(provider, session)
  await a11yPage(provider, session, { maxNodes: 25 })
  const beforeExecute = Date.now()
  await provider.execute(session, { script: '1', timeoutMs: 12_345 })

  const snapshot = evaluations.find(entry => entry.expression.includes('const cap ='))
  const a11y = evaluations.find(entry => entry.expression.includes('const includeHidden'))
  const execute = evaluations.at(-1)
  for (const entry of [snapshot, a11y, execute]) {
    assert.ok(entry !== undefined, 'the operation evaluated in the page')
    assert.equal(typeof entry.options?.deadline, 'number', 'the carrier receives an operation deadline')
  }
  assert.ok(snapshot.options.deadline - beforeProjections > 25_000)
  assert.ok(snapshot.options.deadline - beforeProjections <= 31_000)
  assert.ok(a11y.options.deadline - beforeProjections > 25_000)
  assert.ok(a11y.options.deadline - beforeProjections <= 31_000)
  assert.ok(execute.options.deadline - beforeExecute > 10_000)
  assert.ok(execute.options.deadline - beforeExecute <= 12_345)
  provider.dispose()
})
