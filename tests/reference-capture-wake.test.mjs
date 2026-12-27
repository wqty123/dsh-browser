// Issue #529: a newly accepted reference wakes delivery polling immediately instead of waiting out idle backoff.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createReferenceCapture } from '../src/client/reference-capture-owner.ts'

const intent = { capture: { ok: true, events: [{ kind: 'text', exact: 'new quote' }] } }

test('a newly captured reference invokes the immediate delivery wake callback once the server accepts it', async t => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const requests = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init.body)))
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const current = { getSnapshot: () => ({ key: 'session-a' }), subscribe: () => () => {} }
  const context = { get: name => name === 'uiSession' ? { adapter: { current } } : undefined }
  const events = []
  const capture = createReferenceCapture(context, new AbortController().signal,
    session => events.push(['activate', session]),
    session => events.push(['wake', session]))
  await capture(intent)
  assert.equal(requests.length, 1)
  assert.deepEqual(events, [['activate', 'session-a'], ['wake', 'session-a']])
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) })
  events.length = 0
  await assert.rejects(capture(intent), /reference capture failed/)
  assert.deepEqual(events, [['activate', 'session-a']], 'a rejected capture must not trigger a poll')
})
