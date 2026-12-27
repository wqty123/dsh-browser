// #527: layoutEpoch guards screenshot-derived coordinates after resize/scroll/reflow.
import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mountCodeTools as mount } from './helpers/mount-code-tools.mjs'
import { install as installProbe } from './helpers/page-probe-fixture.mjs'
import { assertLayoutEpoch } from '../lib/tool-browser/probe-client.js'

test('the page probe layoutEpoch advances on scroll and viewport resize, not on synthetic input', () => {
  const listeners = {}
  const { page, probe } = installProbe({
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn) },
    removeEventListener: (type, fn) => { listeners[type] = (listeners[type] ?? []).filter(item => item !== fn) },
  })
  const start = probe.scanRoots().layoutEpoch
  assert.equal(typeof start, 'number')
  for (const listener of page.document._listeners.scroll ?? []) listener({ type: 'scroll' })
  const afterScroll = probe.scanRoots().layoutEpoch
  assert.ok(afterScroll > start, 'scrolling moves every viewport-relative coordinate')
  for (const listener of listeners.resize ?? []) listener({ type: 'resize' })
  const afterResize = probe.scanRoots().layoutEpoch
  assert.ok(afterResize > afterScroll, 'a viewport resize starts a new layout epoch')
  assert.equal(probe.summary().layoutEpoch, afterResize)
})

test('dsh_browser_snapshot prints and returns layoutEpoch; a coordinate click must cite it', async () => {
  const snapshot = async () => ({
    url: 'https://example.test/', title: 'Example', truncated: false, mutationGeneration: 4, layoutEpoch: 17,
    elements: [{ ref: 1, kind: 'button', label: 'Go', selector: '#go', x: 10, y: 20 }],
  })
  let epoch = 17
  const pageOperation = async (_session, request) => {
    if (request.operation === 'probe' && request.method === 'scanRoots') return { ok: true, value: JSON.stringify({ layoutEpoch: epoch, mutationGeneration: 4 }) }
    if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: '{}' }
    return { ok: true, value: '1' }
  }
  const { tools, exec } = mount({ snapshot, pageOperation }, { surface: 'tools' })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_snapshot').execute({ coords: true }, exec)
  assert.equal(value.layoutEpoch, 17)
  assert.match(tools.get('dsh_browser_snapshot').output.render({ coords: true }, value)[0].text, /Layout epoch: 17/)
  const click = tools.get('dsh_browser_click')
  epoch = 18
  await assert.rejects(click.execute({ x: 10, y: 20, layoutEpoch: 17 }, exec), /stale_layout_epoch.*current 18/su)
  const ok = await click.execute({ x: 10, y: 20, layoutEpoch: 18 }, exec)
  assert.equal(ok.clicked, true)
})

test('a first snapshot gets layoutEpoch from the probe summary installed after the read', async () => {
  const snapshot = async () => ({ url: 'https://example.test/', truncated: false,
    elements: [{ ref: 1, kind: 'button', label: 'Go', selector: '#go', x: 10, y: 20 }] })
  const pageOperation = async (_session, request) => {
    if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({ layoutEpoch: 31, humanGeneration: 0 }) }
    if (request.operation === 'probe' && request.method === 'scanRoots') return { ok: true, value: JSON.stringify({ layoutEpoch: 31, mutationGeneration: 0 }) }
    return { ok: true, value: '1' }
  }
  const { tools, exec } = mount({ snapshot, pageOperation }, { surface: 'core' })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_snapshot').execute({ coords: true }, exec)
  assert.equal(value.layoutEpoch, 31)
})

test('assertLayoutEpoch is a no-op without a supplied epoch and fails closed when the probe is unavailable', async () => {
  const calls = []
  const browser = { pageOperation: async (_session, request) => { calls.push(request); return { ok: true, value: JSON.stringify({ layoutEpoch: 9 }) } } }
  await assertLayoutEpoch(browser, 's', undefined, undefined, 't')
  assert.equal(calls.length, 0)
  await assertLayoutEpoch(browser, 's', 9, undefined, 't')
  assert.equal(calls.length, 1)
  await assert.rejects(assertLayoutEpoch({ pageOperation: async () => { throw new Error('probe missing') } }, 's', 9, undefined, 'dsh_browser_click'), /could not be verified|probe missing/)
  await assert.rejects(assertLayoutEpoch(browser, 's', '9', undefined, 't'), /layoutEpoch must be the non-negative integer/)
})
