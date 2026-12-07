import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'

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


test('fixed time cannot complete after the wait deadline', async () => {
  const host = makeHost()
  host.page.wait = { urlOk: true, loadedOk: true, foundOk: true, textPresent: false, gonePresent: false, href: 'https://a.example/', readyState: 'complete' }
  const p = new ElectronBrowserProvider(host)
  const sid = await p.open()
  const result = await waitForPage(p, sid, { timeMs: 40, timeoutMs: 20 })
  assert.equal(result.ready, false)
  assert.equal(result.conditions.find(row => row.kind === 'time').satisfied, false)
  host.page.wait = { ...host.page.wait, textPresent: true }
  const immediate = await waitForPage(p, sid, { text: 'Ready', timeoutMs: 0 })
  assert.equal(immediate.ready, true, 'a zero-budget wait still performs its immediate check')
  host.page.wait = { ...host.page.wait, textPresent: false }
  const immediateMiss = await waitForPage(p, sid, { text: 'Ready', timeoutMs: 0 })
  assert.equal(immediateMiss.ready, false)
  await p.close(sid)
})

test('a positive-budget wait does not use a first poll that finishes late', async () => {
  const host = makeHost({
    command: async method => {
      if (method === 'Runtime.evaluate') await new Promise(resolve => setTimeout(resolve, 30))
    },
  })
  host.page.wait = { urlOk: true, loadedOk: true, foundOk: true, textPresent: false, gonePresent: false, href: 'https://a.example/', readyState: 'complete' }
  const p = new ElectronBrowserProvider(host)
  const sid = await p.open()
  const result = await waitForPage(p, sid, { timeMs: 25, timeoutMs: 20 })
  assert.equal(result.ready, false)
  await p.close(sid)
})

test('the page wait expression reads text in same-origin frames', async () => {
  const host = makeHost()
  host.page.wait = { urlOk: true, loadedOk: true, foundOk: true, textPresent: true, gonePresent: false, href: 'https://a.example/', readyState: 'complete' }
  const p = new ElectronBrowserProvider(host)
  const sid = await p.open()
  await waitForPage(p, sid, { text: 'Frame ready', textGone: 'Frame loading', timeoutMs: 1000 })
  const expression = host.events.evaluates.find(value => value.includes('const visibleText'))
  assert.ok(expression, 'the wait expression was evaluated')

  const makeDocument = (text, frames = []) => ({
    body: { innerText: text },
    readyState: 'complete',
    querySelectorAll: selector => selector === 'iframe,frame' ? frames : [],
  })
  const frameDocument = makeDocument('Frame ready\nFrame loading')
  const document = makeDocument('', [{ contentDocument: frameDocument }])
  const state = vm.runInNewContext(expression, { document, location: { href: 'https://a.example/' } })
  assert.equal(state.textPresent, true)
  assert.equal(state.gonePresent, true)
  await p.close(sid)
})
