import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { snapshotPage } from '../lib/browser/page-operations.js'
import { makeHost } from './helpers/provider-host.mjs'

test('a timed-out execution quarantines its guest without silently replacing its page', async () => {
  const host = makeHost({ evaluate: () => new Promise(() => {}) })
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open()
  await provider.navigate(session, { url: 'https://example.com/' })
  const before = (await provider.listTabs(session))[0]
  const handle = host.views.values().next().value
  await assert.rejects(provider.execute(session, { script: 'while (true) {}', timeoutMs: 5 }), { code: 'BROWSER_EXECUTE_TIMEOUT' })
  assert.equal(host.views.size, 1)
  assert.equal(host.views.values().next().value, handle)
  assert.deepEqual((await provider.listTabs(session))[0], before)
  await assert.rejects(snapshotPage(provider, session), { code: 'BROWSER_GUEST_QUARANTINED' })
  await provider.reset(session)
  assert.notEqual((await provider.listTabs(session))[0].id, before.id)
  await provider.close(session)
})

test('a terminated page that answers again leaves quarantine without replacing its tab', async () => {
  const host = makeHost({ evaluate: (_method, params) => params.expression.includes('while (true)') ? new Promise(() => {}) : undefined })
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open()
  await provider.navigate(session, { url: 'https://example.com/' })
  const before = (await provider.listTabs(session))[0]

  await assert.rejects(provider.execute(session, { script: 'while (true) {}', timeoutMs: 5 }), { code: 'BROWSER_EXECUTE_TIMEOUT' })
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve))

  const snapshot = await snapshotPage(provider, session)
  assert.equal(snapshot.url, 'https://example.com/')
  assert.deepEqual((await provider.listTabs(session))[0], before)
  await provider.close(session)
})
