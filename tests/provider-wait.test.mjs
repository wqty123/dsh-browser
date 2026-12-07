import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { waitForPage } from '../lib/browser/page-operations.js'
import { makeHost } from './helpers/provider-host.mjs'

test('wait reports satisfied and missing text/selector conditions', async () => {
  const host = makeHost()
  host.page.wait = { urlOk: true, loadedOk: true, foundOk: false, textPresent: true, gonePresent: false, href: 'https://a.example/', readyState: 'complete' }
  const p = new ElectronBrowserProvider(host)
  const sid = await p.open()
  const met = await waitForPage(p, sid, { text: 'Ready', selector: '#done', match: 'any', timeoutMs: 1000 })
  assert.equal(met.ready, true)
  assert.deepEqual(met.satisfied, ['text "Ready" appeared'])
  assert.equal(met.conditions.find(row => row.kind === 'selector').satisfied, false)

  host.page.wait = { urlOk: true, loadedOk: true, foundOk: false, textPresent: false, gonePresent: true, href: 'https://a.example/', readyState: 'complete' }
  const missed = await waitForPage(p, sid, { text: 'Ready', selector: '#done', timeoutMs: 250 })
  assert.equal(missed.ready, false)
  assert.ok(missed.missing.includes('text "Ready" did not appear'))
  assert.ok(missed.missing.includes('selector "#done" was not found'))
  assert.deepEqual(missed.satisfied, [])
  const timed = await waitForPage(p, sid, { timeMs: 1, timeoutMs: 1000 })
  assert.equal(timed.ready, true)
  assert.ok(timed.satisfied.includes('1ms passed'))
  host.page.wait = { urlOk: true, loadedOk: false, foundOk: false, textPresent: true, gonePresent: false, href: 'https://a.example/', readyState: 'loading' }
  const beforeLoad = await waitForPage(p, sid, { text: 'Ready', timeoutMs: 1000 })
  assert.equal(beforeLoad.ready, true, 'an explicit text condition does not implicitly require page load')
  await p.close(sid)
})

