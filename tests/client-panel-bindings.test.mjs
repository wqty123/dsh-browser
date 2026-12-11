import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SETTINGS,
  ROUTE,
  activeDocument,
  activeSandbox,
  bridgeButton,
  clientBundle,
  bridgeRuntime,
  createBrowserInitializationJournal,
  createBrowserInitializationReader,
  documentWith,
  elements,
  failedRuntime,
  lazyLocale,
  maintenanceDocument,
  maintenanceFixture,
  maintenanceTimers,
  makeDocument,
  makeShellTree,
  makeStrip,
  managedSidebar,
  mount,
  proxied,
  rc5Tree,
  readinessComponent,
  readinessFetch,
  recordingSidebar,
  recordingWorkspace,
  renderPanel,
  revealingSidebar,
  textOf,
  tick,
  transactionFixture,
  watchHostFetch,
} from './helpers/client-panel-harness.mjs'

test('an initialization for an undisplayed conversation never changes the selected Session', async () => {
  const f = transactionFixture(), switched = []
  const { panel } = await mount({ render: false, sidebarRight: f.service, document: f.fixture.document, initializationReader: f.reader, uiWorkspace: { openSession: id => switched.push(id) } })
  const result = await panel.initializePanel('session-other', 'https://page.example/', { viewId: 'v', deadline: Date.now() + 1000 })
  assert.equal(result.code, 'panel-not-displayed')
  assert.deepEqual(switched, [])
  assert.equal(f.calls.opened.length, 0)
})

for (const sameUrl of [false, true]) {
  test(`logical views create distinct native tabs with ${sameUrl ? 'the same' : 'different'} URLs`, async () => {
    const fixture = managedSidebar()
    const { panel } = await mount({ sidebarRight: fixture.service, document: fixture.fixture.document })
    const firstUrl = 'https://first.example/'
    const secondUrl = sameUrl ? firstUrl : 'https://second.example/'
    const first = panel.openPanel('session-a', firstUrl, { viewId: 'view-a' })
    const second = panel.openPanel('session-a', secondUrl, { viewId: 'view-b' })

    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.notEqual(first.guestId, second.guestId)
    assert.notEqual(first.tabId, second.tabId)
    assert.equal(fixture.calls.opened.length, 2)
    assert.equal(fixture.pages.get(first.tabId).url, firstUrl)
    assert.equal(fixture.pages.get(second.tabId).url, secondUrl)

    const previous = panel.openPanel('session-a', 'https://changed-first.example/', { viewId: 'view-a', guestId: first.guestId })
    assert.equal(previous.guestId, first.guestId, 'navigating an old logical view keeps its native page')
    assert.equal(previous.tabId, first.tabId)
    assert.equal(previous.focused, first.tabId, 'the requested tab is selected, even while the other one is visible')
    fixture.pages.get(first.tabId).url = 'https://changed-first.example/'
    assert.equal(fixture.pages.get(second.tabId).url, secondUrl, 'a CDP navigation on the first guest leaves the second URL intact')
    assert.equal(fixture.calls.opened.length, 2, 'changing URLs does not create a replacement tab')
    assert.equal(panel.panelGuest('session-a', undefined, { viewId: 'view-b' }).guestId, second.guestId)
    assert.equal(panel.panelGuest('session-a', first.tabId, { viewId: 'view-b' }).guestId, null, 'a stale poll cannot override the view binding')
    assert.equal(panel.panelGuest('session-a', undefined, { viewId: 'uninitialized' }).guestId, null, 'a new view cannot poll a neighbour guest')
  })
}

test('an explicit cached guest binds and reveals its exact native tab after the client reloads', async () => {
  const fixture = managedSidebar({ existing: [
    { id: 'visible-first', guestId: 11, url: 'https://first.example/' },
    { id: 'cached-second', guestId: 12, url: 'https://second.example/' },
  ] })
  const { panel } = await mount({ sidebarRight: fixture.service, document: fixture.fixture.document })
  const result = panel.openPanel('session-a', 'https://second.example/', { viewId: 'view-b', guestId: 12 })
  assert.equal(result.guestId, 12)
  assert.equal(result.tabId, 'cached-second')
  assert.equal(result.focused, 'cached-second')
  assert.deepEqual(fixture.calls.focused, ['cached-second'])
  assert.equal(fixture.calls.opened.length, 0)
})

test('identical logical view ids in different conversations retain separate native bindings', async () => {
  const fixture = rc5Tree()
  let displayed = 'session-a'
  const switched = []
  const focused = []
  const { panel } = await mount({
    document: fixture.document,
    uiWorkspace: { openSession: owner => { switched.push(owner); displayed = owner } },
    sidebarRight: {
      screen: () => ({ sessionId: displayed }),
      tabsIn: owner => owner === 'session-a'
        ? [{ id: 'tab1', kind: 'browser' }, { id: 'tab2', kind: 'browser' }]
        : [{ id: 'tab1', kind: 'browser' }],
      openTabIn: () => assert.fail('both requested native guests already exist'),
      isExpanded: () => true,
      focus: id => focused.push([displayed, id]),
    },
  })
  const own = panel.openPanel('session-a', 'https://page11.example/', { viewId: 'same-view-id', guestId: 11 })
  const other = panel.openPanel('session-b', 'https://page99.example/', { viewId: 'same-view-id', guestId: 99 })
  assert.equal(own.guestId, 11)
  assert.equal(other.guestId, 99)
  assert.equal(panel.panelGuest('session-a', undefined, { viewId: 'same-view-id' }).guestId, 11)
  assert.equal(panel.panelGuest('session-b', undefined, { viewId: 'same-view-id' }).guestId, 99)
  assert.deepEqual(switched, ['session-b'])
  assert.deepEqual(focused, [['session-a', 'tab1'], ['session-b', 'tab1']])
})

test('a logical view cannot claim a guest already bound to another view', async () => {
  const fixture = managedSidebar()
  const { panel } = await mount({ sidebarRight: fixture.service, document: fixture.fixture.document })
  const first = panel.openPanel('session-a', 'https://first.example/', { viewId: 'view-a' })
  const refused = panel.openPanel('session-a', 'https://second.example/', { viewId: 'view-b', guestId: first.guestId })
  assert.equal(refused.ok, false)
  assert.equal(refused.guestId, null)
  assert.match(refused.reason, /cannot be assigned/)
  assert.equal(panel.panelGuest('session-a', undefined, { viewId: 'view-a' }).guestId, first.guestId)
})

test('a missing cached guest is refused instead of replacing the page', async () => {
  const fixture = managedSidebar({ existing: [{ id: 'human-page', guestId: 11, url: 'https://human.example/' }] })
  const { panel } = await mount({ sidebarRight: fixture.service, document: fixture.fixture.document })
  const result = panel.openPanel('session-a', 'https://replacement.example/', { viewId: 'lost-view', guestId: 88 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'BROWSER_GUEST_CLOSED')
  assert.equal(result.guestId, null)
  assert.equal(fixture.pages.get('human-page').url, 'https://human.example/')
  assert.equal(fixture.calls.opened.length, 0)
})

test('a pending native tab remains bound while its guest attaches and the requested URL changes', async () => {
  const fixture = managedSidebar({ attach: false })
  const { panel } = await mount({ sidebarRight: fixture.service, document: fixture.fixture.document })
  const first = panel.openPanel('session-a', 'https://first.example/', { viewId: 'view-a' })
  const second = panel.openPanel('session-a', 'https://second.example/', { viewId: 'view-a' })
  assert.equal(first.guestId, null)
  assert.equal(second.guestId, null)
  assert.equal(first.tabId, second.tabId)
  assert.equal(fixture.calls.opened.length, 1)
  fixture.pages.get(first.tabId).ready = true
  assert.equal(panel.panelGuest('session-a', first.tabId, { viewId: 'view-a' }).guestId, 101)
  const attached = panel.openPanel('session-a', 'https://second.example/', { viewId: 'view-a' })
  assert.equal(attached.guestId, 101)
  assert.equal(attached.created, false)
})

test('a closed native tab fails without replacing either logical view', async () => {
  const fixture = managedSidebar()
  const { panel } = await mount({ sidebarRight: fixture.service, document: fixture.fixture.document })
  const first = panel.openPanel('session-a', 'https://first.example/', { viewId: 'view-a' })
  const second = panel.openPanel('session-a', 'https://second.example/', { viewId: 'view-b' })
  const closed = fixture.pages.get(first.tabId)
  closed.ready = false
  fixture.tabs.splice(fixture.tabs.findIndex(tab => tab.id === first.tabId), 1)
  const replacement = panel.openPanel('session-a', 'https://replacement.example/', { viewId: 'view-a', guestId: first.guestId })
  assert.equal(replacement.ok, false)
  assert.equal(replacement.code, 'BROWSER_GUEST_CLOSED')
  assert.equal(fixture.pages.get(second.tabId).url, 'https://second.example/')
  assert.equal(fixture.calls.opened.length, 2)
})

test('a create-only open never adopts even one unclaimed user page', async () => {
  const fixture = managedSidebar({ existing: [{ id: 'human-page', guestId: 11, url: 'https://human.example/' }] })
  const { panel } = await mount({ sidebarRight: fixture.service, document: fixture.fixture.document })
  const result = panel.openPanel('session-a', 'https://new.example/', { viewId: 'view-new', createOnly: true })
  assert.equal(result.ok, true)
  assert.equal(result.created, true)
  assert.notEqual(result.guestId, 11)
  assert.equal(fixture.calls.opened.length, 1)
  assert.equal(fixture.pages.get('human-page').url, 'https://human.example/')
})

test('split panes with several visible unclaimed guests create a tab instead of guessing by list order', async () => {
  const fixture = managedSidebar({ existing: [
    { id: 'split-a', guestId: 11, url: 'https://first.example/' },
    { id: 'split-b', guestId: 12, url: 'https://second.example/' },
  ] })
  for (const page of fixture.pages.values()) page.visible = true
  const { panel } = await mount({ sidebarRight: fixture.service, document: fixture.fixture.document })
  const result = panel.openPanel('session-a', 'https://new.example/', { viewId: 'view-new' })
  assert.equal(result.ok, true)
  assert.equal(result.created, true)
  assert.notEqual(result.guestId, 11)
  assert.notEqual(result.guestId, 12)
  assert.equal(fixture.calls.opened.length, 1)
})

test('a shell that deduplicates a new view onto a bound tab refuses instead of sharing it', async () => {
  const fixture = managedSidebar()
  const { panel } = await mount({ sidebarRight: fixture.service, document: fixture.fixture.document })
  const first = panel.openPanel('session-a', 'https://first.example/', { viewId: 'view-a' })
  fixture.service.openTabIn = () => {}
  const second = panel.openPanel('session-a', 'https://second.example/', { viewId: 'view-b' })
  assert.equal(second.ok, false)
  assert.equal(second.guestId, null)
  assert.match(second.reason, /new browser tab/)
  assert.equal(fixture.pages.get(first.tabId).url, 'https://first.example/')
})

test('a page for a conversation the shell is not showing asks the shell to show it', async () => {
  const { service } = revealingSidebar({ onScreen: 'session-b' })
  const workspace = recordingWorkspace()
  // No strip for session-a: this conversation's panel DOM is absent, and another conversation is
  // the one on screen.
  const { panel } = await mount({
    sidebarRight: service,
    uiWorkspace: workspace.service,
    document: documentWith(),
  })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.deepEqual(workspace.calls, ['session-a'], 'the shell is asked to display that conversation, once')
  assert.equal(verdict.switched, true, 'and the verdict says so, so the caller retries instead of failing')
  assert.equal(verdict.panel, false, 'the panel really was absent at the time of the request')
})

test('a conversation whose panel is already mounted is never switched away from', async () => {
  // A request for the displayed conversation never reopens its view.
  const { service } = revealingSidebar()
  const workspace = recordingWorkspace()
  const { panel } = await mount({
    sidebarRight: service,
    uiWorkspace: workspace.service,
    document: documentWith(makeStrip('session-a')),
  })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.deepEqual(workspace.calls, [])
  assert.equal(verdict.switched, undefined)
  assert.equal(verdict.ok, true)
})

test('a host without the workspace service still places the tab and reports no switch', async () => {
  const { service, state } = revealingSidebar()
  const { panel } = await mount({ sidebarRight: service, document: documentWith() })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.switched, undefined, 'nothing was switched, and nothing claims it was')
  assert.equal(state.placementCalls.length, 1, 'the placement path still ran')
})

