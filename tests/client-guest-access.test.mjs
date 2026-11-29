import { test } from 'node:test'
import assert from 'node:assert/strict'
import { watchGuestAccess } from '../src/client/browser/guest-access.ts'
import { GUEST_ACCESS_GLOBAL, GUEST_ACCESS_ROUTE, GUEST_ACCESS_REVOKE_ROUTE } from '../assets/browser-policy.mjs'

function install(options = {}) {
  const token = Object.hasOwn(options, 'token') ? options.token : 'host-token'
  const renewal = options.renewal ?? { ok: true, status: 200, body: { token: 'host-token', expiresAt: 1 } }
  const frames = options.frames
  const calls = []
  const listeners = {}
  const cleanups = []
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    access: globalThis[GUEST_ACCESS_GLOBAL],
  }
  globalThis.window = {
    addEventListener(name, listener) { listeners[name] = listener },
    removeEventListener(name) { delete listeners[name] },
  }
  if (frames === undefined) delete globalThis.document
  else globalThis.document = { visibilityState: 'visible', querySelectorAll: () => frames, addEventListener() {}, removeEventListener() {} }
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init?.body === undefined ? undefined : JSON.parse(init.body) })
    return {
      ok: renewal.ok,
      status: renewal.status,
      async json() { return renewal.body },
    }
  }
  if (token === undefined) delete globalThis[GUEST_ACCESS_GLOBAL]
  else globalThis[GUEST_ACCESS_GLOBAL] = { token, revocation: 'host-revocation' }
  watchGuestAccess({ effect(callback) { cleanups.push(callback()) } })
  return {
    calls,
    listeners,
    cleanup() {
      for (const cleanup of cleanups.splice(0)) cleanup()
      if (previous.window === undefined) delete globalThis.window
      else globalThis.window = previous.window
      if (previous.document === undefined) delete globalThis.document
      else globalThis.document = previous.document
      globalThis.fetch = previous.fetch
      if (previous.access === undefined) delete globalThis[GUEST_ACCESS_GLOBAL]
      else globalThis[GUEST_ACCESS_GLOBAL] = previous.access
    },
  }
}

test('the guest access watcher renews the host capability through the owner route', async t => {
  const mounted = install()
  t.after(mounted.cleanup)
  assert.equal(mounted.calls.length, 1)
  assert.equal(mounted.calls[0].url, GUEST_ACCESS_ROUTE)
  assert.equal(mounted.calls[0].init.credentials, 'same-origin')
  assert.deepEqual(mounted.calls[0].body, { token: 'host-token', revocation: 'host-revocation' })
})

test('authentication loss revokes the capability instead of waiting for idle expiry', async t => {
  const mounted = install({ renewal: { ok: false, status: 401, body: {} } })
  t.after(mounted.cleanup)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(mounted.calls.map(call => call.url), [GUEST_ACCESS_ROUTE, GUEST_ACCESS_REVOKE_ROUTE])
  assert.deepEqual(mounted.calls[1].body, { token: 'host-token', revocation: 'host-revocation' })
})

test('a rotated capability is broadcast into live opaque guest frames', async t => {
  const sent = []
  const frame = { contentWindow: { postMessage(data) { sent.push(data) } } }
  const mounted = install({ frames: [frame], renewal: { ok: true, status: 200, body: { token: 'b'.repeat(32), expiresAt: 2, revocation: 'new-revocation' } } })
  t.after(mounted.cleanup)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, [{ type: 'dsh.browser.guest.access', token: 'b'.repeat(32) }])
  mounted.calls.length = 0
  mounted.listeners.pagehide({ persisted: false })
  assert.deepEqual(mounted.calls[0].body, { token: 'b'.repeat(32), revocation: 'new-revocation' })
})

test('pagehide revokes the capability with a keepalive request unless the page is persisted', async t => {
  const mounted = install()
  t.after(mounted.cleanup)
  mounted.calls.length = 0
  mounted.listeners.pagehide({ persisted: true })
  assert.equal(mounted.calls.length, 0)
  mounted.listeners.pagehide({ persisted: false })
  assert.equal(mounted.calls.length, 1)
  assert.equal(mounted.calls[0].url, GUEST_ACCESS_REVOKE_ROUTE)
  assert.equal(mounted.calls[0].init.keepalive, true)
  assert.deepEqual(mounted.calls[0].body, { token: 'host-token', revocation: 'host-revocation' })
})

test('the watcher stays inert when the host did not inject a guest capability', t => {
  const mounted = install({ token: undefined })
  t.after(mounted.cleanup)
  assert.equal(mounted.calls.length, 0)
  assert.equal(mounted.listeners.pagehide, undefined)
})
