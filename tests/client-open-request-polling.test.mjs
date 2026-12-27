// Issue #529: open-request polling is lifecycle-owned, single-flight per conversation, and TTL-aware.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeDocument, mount } from './helpers/client-panel-harness.mjs'
import {
  OPEN_REQUEST_IDLE_MAX_MS,
  OPEN_REQUEST_POLL_MS,
  openRequestPollDelay,
} from '../src/client/settings/panel-sidebar-service.ts'

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

function fakeDocument() {
  const listeners = new Map()
  const document = makeDocument({
    visibilityState: 'visible',
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(handler)
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler)
    },
  })
  return {
    document,
    setVisibility(state) { document.visibilityState = state },
    dispatch(type) { for (const handler of [...(listeners.get(type) ?? [])]) handler({ type }) },
    listenerCount(type) { return listeners.get(type)?.size ?? 0 },
  }
}

function fakeTimers() {
  const intervals = new Map(), timeouts = new Map()
  let serial = 0
  return {
    setInterval(callback, ms) { const id = ++serial; intervals.set(id, { callback, ms }); return id },
    clearInterval(id) { intervals.delete(id) },
    setTimeout(callback, ms) { const id = ++serial; timeouts.set(id, { callback, ms }); return id },
    clearTimeout(id) { timeouts.delete(id) },
    intervalCount() { return intervals.size },
    tickIntervals() { for (const entry of [...intervals.values()]) entry.callback() },
  }
}

function sidebar(initial) {
  let current = initial
  return {
    service: { screen: () => ({ sessionId: current }) },
    set(sessionId) { current = sessionId },
  }
}

test('open-request idle cadence stays below the host 10 s open-record TTL', () => {
  assert.equal(openRequestPollDelay(0), OPEN_REQUEST_POLL_MS)
  assert.equal(openRequestPollDelay(1), 4000)
  assert.equal(openRequestPollDelay(2), OPEN_REQUEST_IDLE_MAX_MS)
  assert.equal(openRequestPollDelay(8), OPEN_REQUEST_IDLE_MAX_MS)
  assert.ok(OPEN_REQUEST_IDLE_MAX_MS < 10_000)
})

test('open-request polling dedupes per session, handles each open once, and cleans up on unload/remount', async t => {
  const timers = fakeTimers()
  const doc = fakeDocument()
  const sessions = sidebar('session-a')
  const requests = []
  const opened = []
  let firstPending = true
  let resolveFirst
  const responseFor = url => {
    const sessionId = new URL(url, 'http://localhost').searchParams.get('session')
    return {
      ok: true, status: 200,
      json: async () => ({
        surface: 'panel',
        open: { url: `https://${sessionId}.example/`, at: 100, owner: `session-${sessionId}` },
      }),
    }
  }
  const fetch = url => {
    const text = String(url)
    if (text.includes('/open-request')) {
      requests.push(text)
      const response = responseFor(text)
      if (firstPending) {
        firstPending = false
        return new Promise(resolve => { resolveFirst = () => resolve(response) })
      }
      return Promise.resolve(response)
    }
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) })
  }
  const mounted = await mount({ fetch, render: false, document: doc.document, timers, sidebarRight: sessions.service })
  mounted.panel.openPanel = (...args) => { opened.push(args) }
  t.after(() => mounted.dispose())
  timers.tickIntervals()
  assert.equal(requests.length, 1, 'the interval starts one open-request fetch')
  doc.dispatch('visibilitychange')
  doc.dispatch('visibilitychange')
  assert.equal(requests.length, 1, 'concurrent wake-ups for the same session coalesce')
  resolveFirst()
  await flush()
  assert.equal(opened.length, 1)
  assert.deepEqual(opened[0], ['session-a', 'https://a.example/'])

  doc.dispatch('visibilitychange')
  await flush()
  assert.equal(opened.length, 1, 'the same open record is not placed twice')
  assert.ok(requests.length >= 2)

  sessions.set('session-b')
  doc.dispatch('visibilitychange')
  await flush()
  assert.equal(opened.length, 2, 'session A\'s handled timestamp does not hide session B\'s open')
  assert.deepEqual(opened[1], ['session-b', 'https://b.example/'])

  assert.equal(timers.intervalCount(), 1)
  const listenersBeforeUnload = doc.listenerCount('visibilitychange')
  mounted.dispose()
  assert.equal(timers.intervalCount(), 0, 'unload clears the interval')
  assert.ok(doc.listenerCount('visibilitychange') < listenersBeforeUnload, 'unload removes the open-request visibility listener')
  const requestsAfterDispose = requests.length
  timers.tickIntervals()
  await flush()
  assert.equal(requests.length, requestsAfterDispose, 'a disposed poller performs no more fetches')

  const remounted = await mount({ fetch, render: false, document: doc.document, timers, sidebarRight: sessions.service })
  remounted.panel.openPanel = () => {}
  t.after(() => remounted.dispose())
  assert.equal(timers.intervalCount(), 1, 'a remount leaves exactly one polling loop')
  doc.dispatch('visibilitychange')
  await flush()
  assert.ok(requests.length > requestsAfterDispose, 'the remounted poller polls again')
})

test('a hidden Chrome Web window still drains open requests instead of timing out at 20 s', async t => {
  const timers = fakeTimers()
  const doc = fakeDocument()
  const sessions = sidebar('session-a')
  let requests = 0
  let pending = null
  const opened = []
  const fetch = url => {
    if (String(url).includes('/open-request')) {
      requests += 1
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ surface: 'panel', open: pending }) })
    }
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) })
  }
  const mounted = await mount({ fetch, render: false, document: doc.document, timers, sidebarRight: sessions.service })
  mounted.panel.openPanel = (...args) => { opened.push(args) }
  t.after(() => mounted.dispose())
  timers.tickIntervals()
  await flush()
  assert.equal(requests, 1)
  doc.setVisibility('hidden')
  pending = { url: 'https://hidden-window.example/', at: 100, owner: 'session-a' }
  await new Promise(resolve => setTimeout(resolve, OPEN_REQUEST_IDLE_MAX_MS + 1))
  timers.tickIntervals()
  await flush()
  assert.equal(requests, 2, 'hidden ticks still drain explicit host open work')
  assert.deepEqual(opened, [['session-a', 'https://hidden-window.example/']], 'the page is placed while Chrome has no visible window')
  doc.setVisibility('visible')
  doc.dispatch('visibilitychange')
  await flush()
  assert.ok(requests >= 3, 'visibility returns still trigger an immediate catch-up poll')
})

test('an open for an off-screen conversation claims it instead of waiting for the 20s sidebar timeout', async t => {
  const timers = fakeTimers()
  const doc = fakeDocument()
  const sessions = sidebar('session-a')
  const claimed = [], opened = []
  const uiWorkspace = { openSession(id) { claimed.push(id); sessions.set('session-b') } }
  const fetch = url => Promise.resolve({
    ok: true, status: 200,
    json: async () => ({
      surface: 'panel',
      open: { url: 'https://offscreen.example/', at: 100, owner: 'session-b' },
    }),
  })
  const mounted = await mount({ fetch, render: false, document: doc.document, timers, sidebarRight: sessions.service, uiWorkspace })
  t.after(() => mounted.dispose())
  mounted.panel.openPanel = (...args) => { opened.push(args) }
  timers.tickIntervals()
  await flush()
  assert.deepEqual(claimed, ['session-b'], 'the window switches to the conversation that owns the open request')
  assert.deepEqual(opened, [], 'nothing is placed until that conversation is on screen')
  doc.dispatch('visibilitychange')
  await flush()
  assert.deepEqual(opened, [['session-b', 'https://offscreen.example/']], 'the next poll places the pending page normally')
})
