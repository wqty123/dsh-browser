import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DesktopBridgeViewHost } from '../src/browser-electron/desktop-bridge-host.ts'
import { ElectronBrowserProvider } from '../src/browser-electron/provider.ts'
import { browserSessionHandle, sessionWireId, tabWireId } from '../src/browser/handles.ts'
import { makeHost } from './helpers/provider-host.mjs'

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

test('DesktopBridgeViewHost distinguishes tab-stale answers from whole-session stale answers', async () => {
  for (const [code, staleSession, shouldEvict] of [
    ['BROWSER_HANDLE_STALE', false, false],
    ['BROWSER_GUEST_CLOSED', false, false],
    ['BROWSER_HANDLE_STALE', true, true],
    ['BROWSER_SESSION_UNKNOWN', false, true],
    ['BROWSER_SESSION_EXPIRED', false, true],
  ]) {
    const staleScopes = []
    const staleTabs = []
    const { scope, tab } = makeHandles()

    const host = createFakeBridgeHost(async payload => {
      if (payload.op === 'ensureSidebar') return { ok: true, id: tab }
      return { ok: false, code, error: 'the browser handle was released', ...(staleSession ? { staleSession: true } : {}) }
    })
    host.onStaleSession(evicted => staleScopes.push(evicted))
    host.onStaleTab(viewId => staleTabs.push(viewId))

    const view = host.createView(tab)
    await assert.rejects(
      () => view.sendCommand('Runtime.evaluate', { expression: '1' }),
      err => err.code === code,
    )

    assert.deepEqual(staleScopes, shouldEvict ? [scope] : [], `${code} staleSession=${staleSession}`)
    assert.deepEqual(staleTabs, shouldEvict ? [] : [tab], 'only one retired tab is invalidated; a live sibling session stays intact')
    assert.equal(host.views.has(tab), false, 'the retired tab view must never stay bound')
    assert.equal(host.retiredSessions.has(scope), shouldEvict)
  }
})

test('DesktopBridgeViewHost notifies onStaleSession on session-scoped stale replies', async () => {
  const staleScopes = []
  const { scope } = makeHandles()

  const host = createFakeBridgeHost(async () => ({
    ok: false,
    code: 'BROWSER_HANDLE_STALE',
    staleSession: true,
    error: 'the browser session was released',
  }))
  host.onStaleSession(evicted => staleScopes.push(evicted))

  await assert.rejects(() => host.listPages(scope), err => err.code === 'BROWSER_HANDLE_STALE')
  assert.deepEqual(staleScopes, [scope])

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

test('a per-tab stale notice evicts only that tab and leaves a usable current tab', async () => {
  const host = makeHost()
  let notify
  host.onStaleTab = handler => { notify = handler }
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open('conv-1')
  await provider.openUrl(session, { url: 'https://one.example/' })
  await provider.openUrl(session, { url: 'https://two.example/', newTab: true })
  const tabs = await provider.listTabs(session)
  assert.equal(tabs.length, 2)
  notify(tabs[0].id)
  const remaining = await provider.listTabs(session)
  assert.deepEqual(remaining.map(tab => tab.id), [tabs[1].id], 'the healthy sibling stays; the stale tab is gone')
  notify(tabs[1].id)
  const fresh = await provider.listTabs(session)
  assert.notEqual(fresh[0].id, tabs[1].id, 'losing the active tab leaves a fresh usable tab')
  assert.equal(fresh[0].active, true)
  await provider.close(session)
})

test('presentation preserves a coded stale handle instead of reporting view-not-presented', async () => {
  const host = makeHost({ presentView: async () => { throw Object.assign(new Error('the browser tab handle is stale; list tabs again'), { code: 'BROWSER_HANDLE_STALE' }) } })
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open('conv-1')
  await provider.navigate(session, { url: 'https://example.test/' })
  await assert.rejects(provider.click(session, { x: 10, y: 20 }), error => {
    assert.equal(error.code, 'BROWSER_HANDLE_STALE')
    assert.doesNotMatch(error.message, /view is not presented/)
    return true
  })
  await provider.close(session)
})
