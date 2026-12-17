import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DesktopBridgeViewHost } from '../src/browser-electron/desktop-bridge-host.ts'
import { ElectronBrowserProvider } from '../src/browser-electron/provider.ts'
import { browserSessionHandle, sessionWireId, tabWireId } from '../src/browser/handles.ts'

function makeHandles(owner = 'conv-1') {
  const session = browserSessionHandle(owner, randomUUID())
  const scope = sessionWireId(session)
  const tab = tabWireId({ ...session, tab: `tab-${randomUUID().slice(0, 8)}` })
  return { session, scope, tab }
}

function createFakeBridgeHost(responder) {
  const host = Object.create(DesktopBridgeViewHost.prototype)
  host.referenceOverlayOwner = 'client'
  host.carrierName = 'desktop-sidebar'
  host.views = new Map()
  host.orphaned = new Map()
  host.retiredSessions = new Set()
  host.activeScope = undefined
  host.lostListener = undefined
  host.staleSessionListener = undefined
  host.isQuiet = () => false
  host.connection = {
    call: async payload => responder(payload),
    close: () => {},
  }
  return host
}

test('DesktopBridgeViewHost notifies onStaleSession and cleans views on BROWSER_HANDLE_STALE / SESSION_UNKNOWN / SESSION_EXPIRED', async () => {
  for (const code of ['BROWSER_HANDLE_STALE', 'BROWSER_SESSION_UNKNOWN', 'BROWSER_SESSION_EXPIRED']) {
    const staleScopes = []
    const { scope, tab } = makeHandles()

    const host = createFakeBridgeHost(async payload => {
      if (payload.op === 'ensureSidebar') return { ok: true, id: tab }
      return { ok: false, code, error: 'the browser handle was released' }
    })
    host.onStaleSession(evicted => staleScopes.push(evicted))

    const view = host.createView(tab)
    await assert.rejects(
      () => view.sendCommand('Runtime.evaluate', { expression: '1' }),
      err => err.code === code,
    )

    assert.deepEqual(staleScopes, [scope], `expected onStaleSession to fire for ${code}`)
    assert.equal(host.views.size, 0, 'views for stale scope must be cleared')
    assert.equal(host.orphaned.size, 0, 'orphaned tabs for stale scope must be cleared')
    assert.ok(host.retiredSessions.has(scope), 'stale scope must be marked retired')
  }
})

test('DesktopBridgeViewHost notifies onStaleSession on listPages and ensureSidebar stale replies', async () => {
  const staleScopes = []
  const { scope } = makeHandles()

  const host = createFakeBridgeHost(async () => ({
    ok: false,
    code: 'BROWSER_HANDLE_STALE',
    error: 'the browser handle was released',
  }))
  host.onStaleSession(evicted => staleScopes.push(evicted))

  await assert.rejects(() => host.listPages(scope), err => err.code === 'BROWSER_HANDLE_STALE')
  assert.deepEqual(staleScopes, [scope])

  // Fresh scope failing during ensureSidebar
  const { scope: scope2, tab: tab2 } = makeHandles()
  const view2 = host.createView(tab2)
  await assert.rejects(
    () => view2.sendCommand('Page.navigate', { url: 'https://example.com/' }),
    err => err.code === 'BROWSER_HANDLE_STALE',
  )
  assert.deepEqual(staleScopes, [scope, scope2])
  assert.equal(host.views.has(tab2), false)
})

test('ElectronBrowserProvider evicts stale session so exists() turns false and next session opens cleanly', async () => {
  let staleListener
  const destroyedViews = []

  const host = {
    carrierName: 'desktop-sidebar',
    available: () => true,
    onStaleSession: listener => { staleListener = listener },
    createView: identity => ({
      id: identity,
      sendCommand: async method => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: 'about:blank' } } }
        return {}
      },
      download: async () => undefined,
    }),
    destroyView: handle => { destroyedViews.push(handle.id) },
    showView: () => {},
    onUserAction: () => {},
  }

  const provider = new ElectronBrowserProvider(host, { httpOnly: false })
  const firstSession = await provider.open('conv-1')
  assert.equal(provider.exists(firstSession), true)
  assert.equal(typeof staleListener, 'function')

  // Simulate bridge retiring the session handle mid-flight
  staleListener(firstSession)
  assert.equal(provider.exists(firstSession), false, 'stale session must be evicted so SessionAuthority opens a new one')
  assert.ok(destroyedViews.length >= 1, 'evicted session tabs must be destroyed locally')

  // Subsequent session creation succeeds cleanly with a fresh session id
  const secondSession = await provider.open('conv-1')
  assert.notEqual(secondSession, firstSession)
  assert.equal(provider.exists(secondSession), true)
  await provider.dispose()
})
