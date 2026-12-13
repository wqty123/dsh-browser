import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { makeHost } from './helpers/provider-host.mjs'
import { scrapePageOperation } from './helpers/scrape-page-operation.mjs'

const item = n => ({ title: `Row ${n}`, url: `https://a.example/${n}` })
const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => item(from + i))

/**
 * A virtualized list of 20 rows where only a window of 10 is mounted at a time: each scroll
 * advances the window by 4, overlapping rows deduplicate, and the last scroll reaches the end.
 */
function virtualizedHost() {
  const rounds = [rows(1, 10), rows(5, 14), rows(9, 18), rows(13, 20), rows(13, 20)]
  const scrolls = [
    { ok: true, advanced: true, atEnd: false },
    { ok: true, advanced: true, atEnd: false },
    { ok: true, advanced: true, atEnd: false },
    { ok: true, advanced: false, atEnd: true },
  ]
  let extractCalls = 0
  let scrollCalls = 0
  const host = makeHost({
    evaluate: (_method, params) => {
      const expression = params.expression || ''
      if (expression.includes('extractAll')) {
        const items = rounds[Math.min(extractCalls, rounds.length - 1)]
        extractCalls += 1
        return { result: { value: { ok: true, total: items.length, items } } }
      }
      if (expression.includes('scrollBy') || expression.includes('scrollTop')) {
        const answer = scrolls[Math.min(scrollCalls, scrolls.length - 1)]
        scrollCalls += 1
        return { result: { value: answer } }
      }
      return undefined
    },
  })
  return { host, counts: () => ({ extractCalls, scrollCalls }) }
}

test('scrape scrollCollect scrolls a virtualized list and deduplicates overlapping rows', async () => {
  const { host, counts } = virtualizedHost()
  const p = new ElectronBrowserProvider(host)
  const sid = await p.open()
  const r = await scrapePageOperation(p, sid, {
    item: 'div.row',
    fields: [{ name: 'title', selector: 'h3' }, { name: 'url', selector: 'a@href' }],
    scrollCollect: {},
  })
  assert.equal(r.count, 20)
  assert.equal(r.total, 20)
  assert.equal(r.deduplicatedCount, 26)
  assert.equal(r.reachedEnd, true)
  assert.equal(r.scrollsPerformed, 4)
  assert.equal(new Set(r.items.map(row => row.url)).size, 20, 'no duplicate rows survive collection')
  assert.deepEqual(r.items[0], item(1))
  assert.deepEqual(r.items[19], item(20))
  assert.equal(counts().scrollCalls, r.scrollsPerformed)
  await p.close(sid)
})

test('scrape scrollCollect honours dedupeBy fields and maxItems', async () => {
  const { host } = virtualizedHost()
  const p = new ElectronBrowserProvider(host)
  const sid = await p.open()
  const capped = await scrapePageOperation(p, sid, {
    item: 'div.row',
    fields: [{ name: 'title', selector: 'h3' }, { name: 'url', selector: 'a@href' }],
    scrollCollect: { maxItems: 7, dedupeBy: 'url' },
  })
  assert.equal(capped.count, 7)
  assert.equal(capped.reachedEnd, false)
  await p.close(sid)
})

test('scrape scrollCollect stops after maxScrolls when the list never ends', async () => {
  let scrollCalls = 0
  let extractCalls = 0
  const host = makeHost({
    evaluate: (_method, params) => {
      const expression = params.expression || ''
      if (expression.includes('extractAll')) {
        extractCalls += 1
        return { result: { value: { ok: true, total: 2, items: [{ title: `row-${extractCalls}a` }, { title: `row-${extractCalls}b` }] } } }
      }
      if (expression.includes('scrollBy') || expression.includes('scrollTop')) {
        scrollCalls += 1
        return { result: { value: { ok: true, advanced: true, atEnd: false } } }
      }
      return undefined
    },
  })
  const p = new ElectronBrowserProvider(host)
  const sid = await p.open()
  const r = await scrapePageOperation(p, sid, {
    item: 'div.row',
    fields: [{ name: 'title', selector: 'h3' }],
    scrollCollect: { maxScrolls: 3, settleMs: 0 },
  })
  assert.equal(r.scrollsPerformed, 3)
  assert.equal(scrollCalls, 3)
  assert.equal(r.reachedEnd, false)
  assert.equal(r.count, 8)
  await p.close(sid)
})

test('scrape without scrollCollect keeps the single-pass extraction shape', async () => {
  let lastExpr = ''
  const host = makeHost({
    evaluate: (_method, params) => {
      lastExpr = params.expression || ''
      return { result: { value: { ok: true, total: 1, count: 1, items: [{ title: 'A' }] } } }
    },
  })
  const p = new ElectronBrowserProvider(host)
  const sid = await p.open()
  const r = await scrapePageOperation(p, sid, { item: 'div.card', fields: [{ name: 'title', selector: 'h3' }] })
  assert.equal(r.count, 1)
  assert.equal(r.scrollsPerformed, undefined)
  assert.match(lastExpr, /const windowTake/)
  assert.equal(lastExpr.includes('scrollBy'), false)
  await p.close(sid)
})
