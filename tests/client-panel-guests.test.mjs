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

test('panelGuests lists only all guests of the named conversation', async () => {
  const { panel } = await mount({ document: documentWith(makeStrip('session-a', [11, 12]), makeStrip('session-b', [99])) })
  assert.deepEqual(Array.from(panel.panelGuests('session-a')), [11, 12])
  assert.deepEqual(Array.from(panel.panelGuests('session-b')), [99])
  assert.deepEqual(Array.from(panel.panelGuests('anonymous')), [])
})

test('closePanelGuest matches a tab by identity and cannot close a same-title neighbour', async () => {
  const clicks = []
  const button = id => ({ getAttribute: key => key === 'aria-label' ? 'Close' : null, click: () => clicks.push(id) })
  const header = (tabId, id) => ({
    __reactFiber$test: { memoizedProps: { tab: { id: tabId } }, return: null },
    getAttribute: () => null,
    querySelectorAll: () => [button(id)],
  })
  const headers = [header('tab-a', 11), header('tab-b', 12)]
  const views = [11, 12].map((id, index) => ({
    getWebContentsId: () => id,
    __reactFiber$test: { memoizedProps: { tab: { id: index ? 'tab-b' : 'tab-a' } }, return: null },
  }))
  const strip = makeStrip('session-a')
  strip.querySelectorAll = selector => selector === 'webview' ? views : selector === '[role=tab]' ? headers : []
  const { panel } = await mount({
    document: documentWith(strip, makeStrip('session-b', [99])),
    sidebarRight: { tabsIn: () => [{ id: 'tab-a' }, { id: 'tab-b' }] },
  })
  assert.equal(panel.closePanelGuest('session-a', 12).ok, true)
  assert.deepEqual(clicks, [12])
  assert.equal(panel.closePanelGuest('session-a', 99).ok, false)
  assert.deepEqual(clicks, [12])
})

test('rc5 lists all imperative guests across one conversation panes without foreign pages', async () => {
  const fixture = rc5Tree()
  const { panel } = await mount({ document: fixture.document })
  assert.deepEqual(Array.from(panel.panelGuests('session-a')), [11, 12])
  assert.deepEqual(Array.from(panel.panelGuests('session-b')), [99])
})

test('rc5 closes an imperative guest through closeIn using verified session and tab attributes', async () => {
  const fixture = rc5Tree()
  const calls = []
  let tabs = [{ id: 'tab1' }, { id: 'tab2' }]
  const { panel } = await mount({ document: fixture.document, sidebarRight: {
    tabsIn: () => tabs,
    closeIn: (sessionId, tabId) => { calls.push([sessionId, tabId]); tabs = tabs.filter(tab => tab.id !== tabId) },
  } })
  assert.equal(panel.closePanelGuest('session-a', 12).ok, true)
  assert.deepEqual(calls, [['session-a', 'tab2']])
  assert.equal(panel.closePanelGuest('session-a', 99).ok, false)
  assert.deepEqual(calls, [['session-a', 'tab2']])
})

test('rc5 reads the visible guest with nested SessionView and SidebarPanel ownership', async () => {
  const fixture = rc5Tree()
  const { panel } = await mount({ document: fixture.document })
  assert.equal(panel.panelGuest('session-a').guestId, 11)
  assert.equal(panel.panelGuest('session-a').url, 'https://page11.example/')
})

test('rc5 includes its floating pane once and excludes a nested foreign session', async () => {
  const fixture = rc5Tree()
  const floating = fixture.guest('session-a', 13, 'tab3')
  floating.attributes = { 'data-dockkit-float': 'float13' }
  floating.parentElement = fixture.ownPanel
  fixture.ownPanel.children.push(floating)
  // A foreign session can also have a tab1. It must never become session-a's guest.
  fixture.body.children = [fixture.own]
  fixture.foreign.parentElement = fixture.ownPanel
  fixture.ownPanel.children.push(fixture.foreign)
  const { panel } = await mount({ document: fixture.document })
  assert.deepEqual(Array.from(panel.panelGuests('session-a')), [11, 12, 13])
  assert.deepEqual(Array.from(panel.panelGuests('session-b')), [99])
})

test('rc5 missing requested owner cannot fall back to another owner stale React session', async () => {
  const fixture = rc5Tree()
  fixture.body.children = [fixture.foreign]
  const staleStrip = fixture.foreign.querySelectorAll('[class*=_tabStrip]')[0]
  staleStrip.__reactFiber$fixture.memoizedProps.sessionId = 'session-a'
  const calls = []
  const { panel } = await mount({ document: fixture.document, sidebarRight: {
    tabsIn: () => [{ id: 'tab1' }],
    closeIn: (...args) => calls.push(args),
  } })
  assert.deepEqual(Array.from(panel.panelGuests('session-a')), [])
  assert.equal(panel.panelGuest('session-a').panel, false)
  assert.equal(panel.closePanelGuest('session-a', 99).ok, false)
  assert.deepEqual(calls, [])
})

test('rc5 refuses conflicting tab attributes rather than choosing one stable id', async () => {
  const fixture = rc5Tree()
  const marker = fixture.ownPanel.querySelectorAll('[data-sidebar-right-tab]')[1]
  marker.attributes['data-dockkit-tab'] = 'tab1'
  const calls = []
  const { panel } = await mount({ document: fixture.document, sidebarRight: {
    tabsIn: () => [{ id: 'tab1' }, { id: 'tab2' }],
    closeIn: (...args) => calls.push(args),
  } })
  assert.equal(panel.closePanelGuest('session-a', 12).ok, false)
  assert.deepEqual(calls, [])
})

test('rc5 reports a no-op closeIn as refused and never tries an alternative tab', async () => {
  const fixture = rc5Tree()
  const calls = []
  const { panel } = await mount({ document: fixture.document, sidebarRight: {
    tabsIn: () => [{ id: 'tab1' }, { id: 'tab2' }],
    closeIn: (...args) => calls.push(args),
  } })
  const result = panel.closePanelGuest('session-a', 12)
  assert.equal(result.ok, false)
  assert.equal(result.closed, 0)
  assert.match(result.reason, /did not remove/)
  assert.deepEqual(calls, [['session-a', 'tab2']])
})

test('rc5 reuses its imperative guest without opening another conversation tab', async () => {
  const fixture = rc5Tree()
  const calls = []
  const { panel } = await mount({ document: fixture.document, sidebarRight: {
    openTabIn: (...args) => calls.push(args),
  } })
  const result = panel.openPanel('session-a', 'https://new.example/')
  assert.equal(result.ok, true)
  assert.equal(result.created, false)
  assert.equal(result.guestId, 11)
  assert.deepEqual(calls, [])
})

test('rc5 never infers missing DOM tab identity from React or another session tab list', async () => {
  for (const mode of ['missing-marker', 'foreign-list', 'outside-owner', 'conflicting-ancestor']) {
    const fixture = rc5Tree()
    const view = fixture.ownPanel.querySelectorAll('webview')[1]
    const marker = view.parentElement
    // Even a plausible React fallback must not override the authoritative modern DOM.
    view.__reactFiber$fixture = { memoizedProps: { tab: { id: 'tab2' } }, return: null }
    if (mode === 'missing-marker' || mode === 'outside-owner') delete marker.attributes['data-sidebar-right-tab']
    if (mode === 'outside-owner') fixture.own.attributes['data-sidebar-right-tab'] = 'tab2'
    if (mode === 'conflicting-ancestor') marker.parentElement.attributes['data-dockkit-tab'] = 'tab1'
    const calls = []
    const { panel } = await mount({ document: fixture.document, sidebarRight: {
      tabsIn: () => [{ id: mode === 'foreign-list' ? 'other-tab' : 'tab2' }],
      closeIn: (...args) => calls.push(args),
    } })
    assert.equal(panel.closePanelGuest('session-a', 12).ok, false, mode)
    assert.deepEqual(calls, [], mode)
  }
})

test('rc5 reports cleanup errors from closeIn without clicking another tab control', async () => {
  const fixture = rc5Tree()
  const calls = []
  const { panel } = await mount({ document: fixture.document, sidebarRight: {
    tabsIn: () => [{ id: 'tab1' }, { id: 'tab2' }],
    closeIn: (...args) => { calls.push(args); throw new Error('cleanup refused') },
  } })
  const result = panel.closePanelGuest('session-a', 12)
  assert.equal(result.ok, false)
  assert.equal(result.closed, 0)
  assert.match(result.reason, /cleanup refused/)
  assert.deepEqual(calls, [['session-a', 'tab2']])
})

test('a shell without closeIn uses only the exact session and tab DOM close button', async () => {
  const fixture = rc5Tree()
  const clicks = []
  for (const header of fixture.body.querySelectorAll('[role=tab]')) {
    const owner = header.closest('[data-sidebar-right-session]').getAttribute('data-sidebar-right-session')
    const button = new fixture.Node('button', { 'aria-label': 'Close same title' })
    button.click = () => clicks.push([owner, header.getAttribute('data-dockkit-tab')])
    button.parentElement = header
    header.children.push(button)
  }
  const { panel } = await mount({ document: fixture.document, sidebarRight: {
    tabsIn: () => [{ id: 'tab1' }, { id: 'tab2' }],
  } })
  assert.equal(panel.closePanelGuest('session-a', 12).ok, true)
  assert.deepEqual(clicks, [['session-a', 'tab2']])
})

test('rc5 refuses duplicate matching fallback tab controls', async () => {
  const fixture = rc5Tree()
  const duplicate = new fixture.Node('button', { role: 'tab', 'data-dockkit-tab': 'tab2' })
  duplicate.parentElement = fixture.ownPanel
  fixture.ownPanel.children.push(duplicate)
  const { panel } = await mount({ document: fixture.document, sidebarRight: {
    tabsIn: () => [{ id: 'tab1' }, { id: 'tab2' }],
  } })
  const result = panel.closePanelGuest('session-a', 12)
  assert.equal(result.ok, false)
  assert.match(result.reason, /one matching tab control/)
})

test('rc5 ignores unready or destroyed guests while listing live guests in its panes', async () => {
  const fixture = rc5Tree()
  const views = fixture.ownPanel.querySelectorAll('webview')
  views[0].getWebContentsId = () => { throw new Error('guest destroyed') }
  views[1].getWebContentsId = () => 0
  const { panel } = await mount({ document: fixture.document })
  assert.deepEqual(Array.from(panel.panelGuests('session-a')), [])
  assert.equal(panel.panelGuest('session-a').panel, true)
  assert.equal(panel.panelGuest('session-a').guestId, null)
})

test('a page placed in a folded column is expanded and focused so its webview can exist', async () => {
  const { state, service } = revealingSidebar()
  const { panel } = await mount({ sidebarRight: service, document: documentWith(makeStrip('session-a')) })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.ok, true)
  assert.equal(verdict.expanded, true, 'the folded column is opened')
  assert.equal(state.expandCalls, 1, 'once per open, not once per poll')
  assert.equal(verdict.focused, 'tab:browser', 'and the placed tab becomes the active one')
  assert.deepEqual(state.focusCalls, ['tab:browser'])
  assert.equal(state.expanded, true, 'the column really ends up open')
})

test('an already expanded column is focused but never folded', async () => {
  // `toggleExpanded` is a toggle, not "make sure expanded": calling it unconditionally would close
  // a column that was already open, which is the same class of mistake in the other direction.
  const { state, service } = revealingSidebar({ expanded: true })
  const { panel } = await mount({ sidebarRight: service, document: documentWith(makeStrip('session-a')) })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.ok, true)
  assert.equal(verdict.expanded, undefined, 'nothing was expanded')
  assert.equal(state.expandCalls, 0)
  assert.equal(state.expanded, true, 'and it is still open')
  assert.deepEqual(state.focusCalls, ['tab:browser'])
})

test('an existing guest in a folded column is revealed without selecting an unrelated browser tab', async () => {
  const { state, service } = revealingSidebar({ tabs: [
    { id: 'first-browser', kind: 'browser' },
    { id: 'another-browser', kind: 'browser' },
  ] })
  const workspace = recordingWorkspace()
  const { panel } = await mount({
    sidebarRight: service,
    uiWorkspace: workspace.service,
    document: documentWith(makeStrip('session-a', [11])),
  })

  assert.equal(panel.panelGuest('session-a').guestId, 11)
  assert.deepEqual([...panel.panelGuests('session-a')], [11])
  assert.equal(state.expandCalls, 0, 'passive guest reads leave presentation alone')
  assert.deepEqual(workspace.calls, [])

  const result = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(result.guestId, 11)
  assert.equal(result.created, false)
  assert.equal(result.displayed, true)
  assert.equal(result.expanded, true)
  assert.equal(state.expanded, true)
  assert.equal(state.expandCalls, 1)
  assert.deepEqual(state.placementCalls, [], 'the existing guest needs no new tab')
  assert.deepEqual(state.focusCalls, [], 'without its tab id no other browser tab is selected')
  assert.deepEqual(workspace.calls, [], 'the displayed owner is not reopened')
})

test('an existing guest in an expanded column keeps the column open on repeated navigation', async () => {
  const { state, service } = revealingSidebar({ expanded: true })
  const { panel } = await mount({
    sidebarRight: service,
    document: documentWith(makeStrip('session-a', [11])),
  })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = panel.openPanel('session-a', 'https://example.com/')
    assert.equal(result.guestId, 11)
    assert.equal(result.displayed, true)
    assert.equal(result.expanded, undefined)
  }
  assert.equal(state.expanded, true)
  assert.equal(state.expandCalls, 0)
  assert.deepEqual(state.placementCalls, [])
  assert.deepEqual(state.focusCalls, [], 'a live guest alone does not identify a tab to focus')
})

test('an existing background guest claims only its owner and waits for that conversation before expanding', async () => {
  const { state, service } = revealingSidebar()
  let displayed = 'session-b'
  service.screen = () => ({ sessionId: displayed })
  const workspace = recordingWorkspace()
  const { panel } = await mount({
    sidebarRight: service,
    uiWorkspace: workspace.service,
    document: makeShellTree({
      own: { sessionId: 'session-a', guestIds: [11] },
      other: { sessionId: 'session-b', guestIds: [22] },
    }),
  })

  const waiting = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(waiting.guestId, 11, 'the other conversation guest is never returned')
  assert.equal(waiting.switched, true)
  assert.equal(waiting.displayed, false)
  assert.deepEqual(workspace.calls, ['session-a'])
  assert.equal(state.expandCalls, 0, 'the on-screen session-b column is untouched')
  assert.deepEqual(state.focusCalls, [])
  assert.deepEqual(state.placementCalls, [])

  displayed = 'session-a'
  const shown = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(shown.guestId, 11)
  assert.equal(shown.displayed, true)
  assert.equal(shown.expanded, true)
  assert.equal(state.expandCalls, 1)
  assert.deepEqual(workspace.calls, ['session-a'], 'the selected owner is not reopened on retry')
})

test('a newly placed browser tab is focused by id and reused while its guest attaches', async () => {
  const held = [{ id: 'old-blank', kind: 'browser' }]
  const focused = []
  let opened = 0
  const { panel } = await mount({
    document: documentWith(makeStrip('session-a')),
    sidebarRight: {
      screen: () => ({ sessionId: 'session-a' }),
      tabsIn: () => held,
      openTabIn: (_session, kind) => {
        opened += 1
        held.push({ id: 'requested-page', kind })
      },
      focus: id => focused.push(id),
    },
  })
  const first = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(first.tabId, 'requested-page')
  assert.equal(first.focused, 'requested-page')
  const second = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(second.created, false)
  assert.equal(second.tabId, 'requested-page')
  assert.equal(opened, 1, 'a second initialization read does not create another browser tab')
  assert.deepEqual(focused, ['requested-page', 'requested-page'])
})

test('deduplicated browser tabs match the requested URL rather than list order', async () => {
  const focused = []
  const held = [
    { id: 'first-blank', kind: 'browser', params: { url: '' } },
    { id: 'target', kind: 'browser', params: { url: 'https://example.com/' } },
    { id: 'last-unrelated', kind: 'browser', params: { url: 'https://other.example/' } },
  ]
  const { panel } = await mount({
    document: documentWith(makeStrip('session-a')),
    sidebarRight: {
      screen: () => ({ sessionId: 'session-a' }),
      tabsIn: () => held,
      openTabIn() {},
      focus: id => focused.push(id),
    },
  })
  const result = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(result.tabId, 'target')
  assert.deepEqual(focused, ['target'])
})

test('ambiguous browser tabs are left to the shell instead of guessing the first or last', async () => {
  const focused = []
  const { panel } = await mount({
    document: documentWith(makeStrip('session-a')),
    sidebarRight: {
      screen: () => ({ sessionId: 'session-a' }),
      tabsIn: () => [{ id: 'first', kind: 'browser' }, { id: 'last', kind: 'browser' }],
      openTabIn() {},
      focus: id => focused.push(id),
    },
  })
  const result = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(result.ok, false)
  assert.match(result.reason, /which browser tab/)
  assert.equal(result.focused, undefined)
  assert.equal(result.tabId, undefined)
  assert.deepEqual(focused, [])
})

test('panel guest polling with an intended tab id cannot return another browser tab', async () => {
  const fixture = rc5Tree()
  const { panel } = await mount({ document: fixture.document })
  assert.equal(panel.panelGuest('session-a', 'tab2').guestId, 12)
  assert.equal(panel.panelGuest('session-a', 'not-attached').guestId, null)
  assert.equal(panel.panelGuest('session-b', 'tab2').guestId, null)
  assert.equal(panel.panelGuest('session-a').guestId, 11, 'the legacy read still follows the drawn page')
})

test('a late guest on the old blank tab cannot satisfy a pending target placement', async () => {
  const fixture = rc5Tree()
  const [oldView, targetView] = fixture.ownPanel.querySelectorAll('webview')
  oldView.getWebContentsId = () => 0
  targetView.getWebContentsId = () => 0
  const held = [{ id: 'tab1', kind: 'browser' }]
  const focused = []
  let opened = 0
  const { panel } = await mount({
    document: fixture.document,
    sidebarRight: {
      screen: () => ({ sessionId: 'session-a' }),
      tabsIn: () => held,
      openTabIn: () => { opened += 1; held.push({ id: 'tab2', kind: 'browser' }) },
      focus: id => focused.push(id),
    },
  })
  assert.equal(panel.openPanel('session-a', 'https://example.com/').tabId, 'tab2')
  oldView.getWebContentsId = () => 11
  const retry = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(retry.guestId, null)
  assert.equal(retry.tabId, 'tab2')
  assert.equal(opened, 1)
  assert.deepEqual(focused, ['tab2', 'tab2'])
  assert.equal(panel.panelGuest('session-a', 'tab2').guestId, null)
  targetView.getWebContentsId = () => 12
  assert.equal(panel.panelGuest('session-a', 'tab2').guestId, 12)
  const attached = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(attached.guestId, 12)
  assert.equal(attached.focused, 'tab2', 'the known placement stays selected after its guest attaches')
  assert.deepEqual(focused, ['tab2', 'tab2', 'tab2'])
  assert.equal(opened, 1)
})

test('a conversation the shell is not showing never moves the column a human is reading', async () => {
  // `toggleExpanded` acts on the ON-SCREEN session, so a request from a background conversation that
  // called it would fold the panel of the conversation the human IS reading. `screen()` is what
  // separates the two, and this is the case it must refuse.
  const { state, service } = revealingSidebar({ onScreen: 'session-b' })
  const { panel } = await mount({ sidebarRight: service, document: documentWith() })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.switched, undefined, 'no workspace service was offered, so nothing is claimed')
  assert.equal(verdict.panel, false, 'no panel for this conversation was found')
  assert.equal(state.expandCalls, 0)
  assert.deepEqual(state.focusCalls, [])
})

test('a displayed conversation whose column was never opened is opened, not skipped', async () => {
  // The measured case: a freshly started shell has NO right sidebar at all until something asks for
  // one. The conversation is displayed, its panel DOM is absent, and the old guard ("only expand
  // when the panel DOM exists") meant nothing could ever open it — every call failed, and the fix
  // that had just shipped was unreachable on a fresh window.
  const { state, service } = revealingSidebar({ onScreen: 'session-a', expanded: false })
  const { panel } = await mount({ sidebarRight: service, document: documentWith() })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.displayed, true, 'the shell says this conversation is the displayed one')
  assert.equal(verdict.expanded, true, 'so the column is opened')
  assert.equal(state.expandCalls, 1)
  assert.deepEqual(state.focusCalls, ['tab:browser'])
})

test('a shell without the expansion API is still driven, and only placed', async () => {
  // An older shell exposes `tabsIn`/`openTabIn` and nothing else. The reveal step must degrade to
  // "place only" instead of throwing into the bridge's evaluate, which would have turned a working
  // carrier on a slightly older desktop into a hard failure.
  const { state, service } = revealingSidebar()
  delete service.isExpanded
  delete service.toggleExpanded
  delete service.focus
  const { panel } = await mount({ sidebarRight: service, document: documentWith(makeStrip('session-a')) })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.ok, true, 'the placement still reports success')
  assert.equal(verdict.expanded, undefined)
  assert.equal(verdict.focused, undefined)
  assert.equal(state.placementCalls.length, 1, 'and the tab was placed exactly once')
})

test('one first-panel transaction awaits mount and the exact guest acknowledgement', async () => {
  const f = transactionFixture()
  const { panel } = await mount({ render: false, sidebarRight: f.service, document: f.fixture.document, initializationReader: f.reader })
  let settled = false
  const pending = panel.initializePanel('session-a', 'https://page.example/', { viewId: 'v', deadline: Date.now() + 1000 })
    .then(value => { settled = true; return value })
  const tab = f.tabs[0]
  assert.equal(f.calls.opened.length, 1)
  f.journal.advance(tab.id, 'mounted')
  await Promise.resolve()
  assert.equal(settled, false)
  f.journal.advance(tab.id, 'navigating')
  const page = f.pages.get(tab.id)
  page.ready = true
  f.journal.advance(tab.id, 'attached', { guestId: String(page.guestId) })
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.rendererNavigation, true)
  assert.equal(result.guestId, page.guestId)
  assert.equal(result.initialization.stage, 'attached')
  assert.equal(f.listeners.size, 0)
  assert.equal(f.calls.opened.length, 1)
})

for (const mode of ['timeout', 'failed', 'missing-identity', 'foreign-identity', 'superseded']) {
  test(`first-panel initialization refuses ${mode} without a substitute page`, async () => {
    const f = transactionFixture()
    const { panel } = await mount({ render: false, sidebarRight: f.service, document: f.fixture.document, initializationReader: f.reader })
    const pending = panel.initializePanel('session-a', 'https://page.example/', { viewId: 'v', deadline: Date.now() + (mode === 'timeout' ? 30 : 1000) })
    const tab = f.tabs[0], page = f.pages.get(tab.id)
    if (mode === 'failed') f.journal.fail(tab.id, 'navigation-failed')
    else if (mode === 'superseded') f.journal.begin({ sessionId: 'session-a', tabId: tab.id, occurrenceId: 'mount-2', navigationRevision: 2, url: 'https://other.example/' })
    else if (mode !== 'timeout') {
      page.ready = true
      f.journal.advance(tab.id, 'mounted')
      f.journal.advance(tab.id, 'navigating')
      f.journal.advance(tab.id, 'attached', mode === 'foreign-identity' ? { guestId: '999' } : {})
    }
    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.code, mode === 'timeout' ? 'BROWSER_DOCUMENT_TIMEOUT' : mode === 'superseded' ? 'panel-navigation-superseded' : mode === 'failed' ? 'BROWSER_NAVIGATION_FAILED' : 'panel-initialization-failed')
    assert.equal(f.calls.opened.length, 1)
    assert.equal(f.listeners.size, 0)
  })
}

test('a placed tab whose panel never mounts refuses fast instead of hanging to the deadline', async () => {
  const f = transactionFixture()
  const reader = createBrowserInitializationReader(
    (_owner, tab) => f.journal.get(tab),
    listener => { f.listeners.add(listener); return () => f.listeners.delete(listener) },
    (_owner, tab) => {
      const page = f.pages.get(tab)
      return page?.ready ? { url: page.url, guestId: String(page.guestId) } : undefined
    },
    undefined,
    () => false, // the conversation's panel controller never mounts
  )
  const { panel } = await mount({ render: false, sidebarRight: f.service, document: f.fixture.document, initializationReader: reader })
  const start = Date.now()
  const result = await panel.initializePanel('session-a', 'https://page.example/', { viewId: 'v', deadline: Date.now() + 30_000 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'panel-initialization-failed')
  assert.match(result.reason, /panel.*did not mount|never arrive/i)
  assert.ok(Date.now() - start < 15_000, `refusal took ${Date.now() - start}ms; the mount grace must not wait for the 30s deadline`)
  assert.equal(f.listeners.size, 0)
})

test('a successor cancels the pending transaction and keeps the same native tab', async () => {
  const f = transactionFixture()
  f.service.navigateTabIn = (owner, tabId, options) => {
    const page = f.pages.get(tabId)
    page.url = options.params.url
    f.journal.begin({ sessionId: owner, tabId, occurrenceId: 'mount-1', navigationRevision: 2, url: page.url })
    return true
  }
  const { panel } = await mount({ render: false, sidebarRight: f.service, document: f.fixture.document, initializationReader: f.reader })
  const first = panel.initializePanel('session-a', 'https://first.example/', { viewId: 'v', deadline: Date.now() + 1000 })
  const next = panel.initializePanel('session-a', 'https://second.example/', { viewId: 'v', deadline: Date.now() + 1000 })
  const page = f.pages.get(f.tabs[0].id)
  page.ready = true
  f.journal.advance(page.id, 'mounted')
  f.journal.advance(page.id, 'navigating')
  f.journal.advance(page.id, 'attached', { guestId: String(page.guestId) })
  assert.equal((await first).code, 'panel-navigation-superseded')
  const result = await next
  assert.equal(result.ok, true)
  assert.equal(result.url, 'https://second.example/')
  assert.equal(f.calls.opened.length, 1)
  assert.equal(f.listeners.size, 0)
})

test('cancellation removes the subscription without replacing or publishing the pending guest', async () => {
  const f = transactionFixture()
  const { panel } = await mount({ render: false, sidebarRight: f.service, document: f.fixture.document, initializationReader: f.reader })
  const pending = panel.initializePanel('session-a', 'https://page.example/', { viewId: 'v', transactionId: 'one', deadline: Date.now() + 1000 })
  assert.equal(panel.cancelPanelInitialization('session-other', 'v', 'one'), false)
  assert.equal(panel.cancelPanelInitialization('session-a', 'v', 'old'), false)
  assert.equal(panel.cancelPanelInitialization('session-a', 'v', 'one'), true)
  assert.equal((await pending).code, 'BROWSER_NAVIGATION_CANCELLED')
  assert.equal(f.listeners.size, 0)
  assert.equal(f.calls.opened.length, 1)
})

