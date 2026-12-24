// Issue #529: idle takeover polling backs off while active takeovers keep their low-latency cadence.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  TAKEOVER_IDLE_MAX_POLL_MS,
  TAKEOVER_POLL_MS,
  connectBrowserTakeover,
  nextTakeoverState,
  sameTakeoverState,
  takeoverPollDelay,
} from '../src/client/browser/takeover-channel.ts'

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

function manualTimers() {
  const pending = new Map()
  let serial = 0
  return {
    setTimeout(callback, ms) { const handle = ++serial; pending.set(handle, { callback, ms }); return handle },
    clearTimeout(handle) { pending.delete(handle) },
    get size() { return pending.size },
    delays() { return [...pending.values()].map(entry => entry.ms) },
    async fireNext() {
      const next = pending.entries().next().value
      if (next === undefined) return undefined
      const [handle, entry] = next
      pending.delete(handle)
      entry.callback()
      await flush()
      return entry.ms
    },
  }
}

test('takeover idle backoff schedule stays under the host 3 s active window', () => {
  assert.equal(takeoverPollDelay(0), TAKEOVER_POLL_MS)
  assert.equal(takeoverPollDelay(1), 800)
  assert.equal(takeoverPollDelay(2), 1600)
  assert.equal(takeoverPollDelay(3), TAKEOVER_IDLE_MAX_POLL_MS)
  assert.equal(takeoverPollDelay(8), TAKEOVER_IDLE_MAX_POLL_MS)
  assert.ok(TAKEOVER_IDLE_MAX_POLL_MS < 3000, 'idle cadence must keep page.seen fresh for host takeover')
})

test('sameTakeoverState compares notice fields and error flag rather than object identity', () => {
  const notice = { id: 'n1', reason: 'login', phase: 'waiting' }
  assert.equal(sameTakeoverState({}, {}), true)
  assert.equal(sameTakeoverState({ notice }, { notice: { ...notice } }), true)
  assert.equal(sameTakeoverState({ notice: { ...notice, phase: 'summary' } }, { notice }), false)
  assert.equal(sameTakeoverState({ notice }, { notice: { ...notice, reason: 'changed' } }), false)
  assert.equal(sameTakeoverState({ notice, error: true }, { notice: { ...notice } }), false)
  assert.equal(sameTakeoverState({ notice, error: true }, { notice: { ...notice }, error: true }), true)
  assert.equal(sameTakeoverState({ error: true }, {}), false)
  const previous = { notice }
  assert.equal(nextTakeoverState(previous, { ...notice }), previous, 'unchanged state keeps object identity')
  assert.notEqual(nextTakeoverState(previous, { ...notice, phase: 'summary' }), previous)
})

test('a pending takeover polls every 400 ms; idle polls back off and stop clears the timer', async t => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const notice = { id: 'n1', reason: 'login', phase: 'waiting' }
  let nextNotice = notice
  let polls = 0
  const operations = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    operations.push(body.operation)
    if (body.operation === 'register') return { ok: true, status: 200, json: async () => ({ lease: 'lease-1' }) }
    if (body.operation === 'poll') {
      polls += 1
      return { ok: true, status: 200, json: async () => ({ notice: nextNotice === undefined ? undefined : { ...nextNotice } }) }
    }
    return { ok: true, status: 200, json: async () => ({}) }
  }
  const controller = new AbortController()
  const timers = manualTimers()
  const changes = []
  connectBrowserTakeover({
    owner: 'owner', tabId: 'tab', pageId: 'page',
    current: () => ({ url: 'https://example.test/', active: true }),
    changed: (activeNotice, error) => { changes.push({ notice: activeNotice, error }) },
    timers,
  }, controller.signal)
  await flush()
  assert.equal(polls, 1)
  assert.deepEqual(changes.at(-1)?.notice, notice)
  assert.deepEqual(timers.delays(), [TAKEOVER_POLL_MS], 'an active takeover keeps the 400 ms cadence')
  const changesAfterFirst = changes.length
  assert.equal(await timers.fireNext(), TAKEOVER_POLL_MS)
  assert.equal(polls, 2)
  assert.equal(changes.length, changesAfterFirst, 'an unchanged notice does not re-emit state')
  assert.deepEqual(timers.delays(), [TAKEOVER_POLL_MS])

  nextNotice = undefined
  assert.equal(await timers.fireNext(), TAKEOVER_POLL_MS)
  assert.equal(polls, 3)
  assert.equal(changes.at(-1)?.notice, undefined)
  assert.deepEqual(timers.delays(), [takeoverPollDelay(1)])
  assert.equal(await timers.fireNext(), 800)
  assert.deepEqual(timers.delays(), [takeoverPollDelay(2)])
  assert.equal(await timers.fireNext(), 1600)
  assert.deepEqual(timers.delays(), [TAKEOVER_IDLE_MAX_POLL_MS])

  controller.abort()
  await flush()
  assert.equal(timers.size, 0, 'abort clears the scheduled poll')
  assert.ok(operations.includes('remove'), 'abort releases the host lease')
})
