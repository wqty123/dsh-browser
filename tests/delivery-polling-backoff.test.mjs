// Issue #529: deliveries polling backs off while empty and pauses while the page is hidden.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDeliveryPoller } from '../src/client/reference/client/production/delivery-client.ts'

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

function manualScheduler() {
  const intervals = new Map()
  let serial = 0
  return {
    setInterval(callback, ms) { const handle = ++serial; intervals.set(handle, { callback, ms }); return handle },
    clearInterval(handle) { intervals.delete(handle) },
    get active() { return intervals.size },
    intervals() { return [...intervals.values()] },
    tick() { for (const entry of [...intervals.values()]) entry.callback() },
  }
}

test('delivery polling backs off on empty responses, resets on work, pauses hidden, and wakes immediately', async t => {
  let time = 0
  let hidden = false
  let session = 'session-a'
  const calls = []
  let nextDeliveries = []
  const http = {
    deliveries: async (sessionId, since) => {
      calls.push({ sessionId, since, at: time })
      const deliveries = nextDeliveries
      nextDeliveries = []
      return { ok: true, sequence: deliveries.length > 0 ? 1 : since, deliveries }
    },
  }
  const scheduler = manualScheduler()
  const poller = createDeliveryPoller({
    http,
    scheduler,
    intervalMs: 1000,
    maxIdleIntervalMs: 4000,
    now: () => time,
    isHidden: () => hidden,
    getSessionId: () => session,
    getSince: () => 0,
    onCycle: () => {},
  })
  t.after(() => poller.dispose())
  poller.start()
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(scheduler.active, 1)

  // First empty response schedules the next poll 2 s out; the 1 s interval tick skips.
  time = 1000
  scheduler.tick()
  await flush()
  assert.equal(calls.length, 1)
  time = 2000
  scheduler.tick()
  await flush()
  assert.equal(calls.length, 2)
  // Second empty response caps at 4 s: ticks at 3 s and 5 s skip, 6 s polls.
  for (const at of [3000, 4000, 5000]) {
    time = at
    scheduler.tick()
    await flush()
  }
  assert.equal(calls.length, 2)
  time = 6000
  scheduler.tick()
  await flush()
  assert.equal(calls.length, 3)

  // A non-empty batch restores the base interval.
  nextDeliveries = [{ intentId: 'one' }]
  time = 10000
  scheduler.tick()
  await flush()
  assert.equal(calls.length, 4)
  time = 11000
  scheduler.tick()
  await flush()
  assert.equal(calls.length, 5)

  // Hidden pauses scheduled polling entirely; a visible wake polls immediately despite the idle pace.
  hidden = true
  time = 14000
  scheduler.tick()
  await flush()
  hidden = false
  scheduler.tick()
  await flush()
  assert.ok(calls.length >= 6, 'a visible tick polls again')
  const beforeWake = calls.length
  hidden = true
  time = 18000
  scheduler.tick()
  await flush()
  assert.equal(calls.length, beforeWake, 'hidden ticks issue no request')
  hidden = false
  await poller.pollOnce()
  assert.equal(calls.length, beforeWake + 1, 'visibility/focus wake polls immediately')

  // Switching sessions immediately queries the new session and resets the cadence.
  nextDeliveries = [{ intentId: 'two' }]
  time = 19000
  scheduler.tick()
  await flush()
  const beforeSwitch = calls.length
  session = 'session-b'
  poller.setSession('session-b')
  await flush()
  assert.equal(calls.at(-1).sessionId, 'session-b')
  assert.ok(calls.length > beforeSwitch)
  poller.dispose()
  assert.equal(scheduler.active, 0, 'dispose clears the interval')
})

test('a hidden delivery poller does not poll for a session switch until it becomes visible again', async t => {
  let hidden = true
  let session = 'session-a'
  const calls = []
  const scheduler = manualScheduler()
  const poller = createDeliveryPoller({
    http: { deliveries: async sessionId => { calls.push(sessionId); return { ok: true, sequence: 0, deliveries: [] } } },
    scheduler, intervalMs: 1000, isHidden: () => hidden, getSessionId: () => session, getSince: () => 0, onCycle: () => {},
  })
  t.after(() => poller.dispose())
  poller.start()
  await flush()
  assert.equal(calls.length, 0, 'starting hidden schedules nothing until visible')
  session = 'session-b'
  poller.setSession('session-b')
  await flush()
  assert.deepEqual(calls, [], 'a hidden session switch must not break the visibility pause')
  hidden = false
  await poller.pollOnce()
  assert.deepEqual(calls, ['session-b'], 'the visibility wake fetches the new session immediately')
})
