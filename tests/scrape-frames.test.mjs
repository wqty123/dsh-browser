import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scrapePageOperation } from '../lib/browser-electron/provider-scrape-operation.js'

test('scrape keeps empty iframe result pages when frames counted matches', async () => {
  const handle = {
    sendCommand: async () => ({ result: { value: { ok: false, error: 'no elements matched: .frame-product' } } }),
  }
  const host = {
    session: () => ({}),
    activeTab: () => ({ handle }),
    interrupt: () => {},
    record: () => {},
    frameContexts: async () => [{ targetId: 'frame-target' }],
    evaluateFrame: async () => ({ ok: true, value: { ok: true, total: 1, count: 0, items: [] } }),
  }
  for (const request of [{ limit: 0 }, { offset: 1, limit: 5 }]) {
    const result = await scrapePageOperation(host, 'session', { item: '.frame-product', fields: [{ name: 'name', selector: '.name' }], ...request })
    assert.equal(result.ok, true)
    assert.deepEqual(result.value, { count: 0, total: 1, items: [] })
  }
})
