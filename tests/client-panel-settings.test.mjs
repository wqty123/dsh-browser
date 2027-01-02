import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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

test('the bundle loads and registers the settings section', async () => {
  const { exports, registration } = await mount()
  assert.equal(exports.name, 'dsh-builtin-browser')
  // Spread it: the bundle's array comes from another realm, and a strict deep compare would
  // fail on the prototype rather than on the contents.
  assert.deepEqual([...exports.inject], ['slots', 'locale'])
  assert.equal(registration.spec.order, 60, 'the panel stays under the host rows')
  assert.equal(registration.spec.locale, 'settings.dsh-builtin-browser')
})

test('Chrome and Edge start in personal mode and offer an explicit separate profile', async () => {
  for (const channel of ['chrome', 'edge']) {
    const mounted = await mount({ settings: { ...DEFAULT_SETTINGS, browser: { channel } } })
    const controls = elements(mounted.tree)
    const profile = controls.find(node => node.props?.label === 'browser.systemProfile')
    assert.equal(profile?.props.value, 'user')
    assert.equal(controls.some(node => node.props?.labelKey === 'browser.profile' || node.props?.label === 'browser.headless'), false)
    profile.props.onChange('plugin')
    await tick()
    const writes = mounted.host.calls.filter(call => call.init?.method === 'PUT')
    assert.deepEqual(writes.map(call => JSON.parse(call.init.body)), [{ browser: { systemProfile: 'plugin' } }])
  }
})

test('separate profiles expose persistence and window controls', async () => {
  for (const channel of ['chrome', 'edge']) {
    const mounted = await mount({ settings: { ...DEFAULT_SETTINGS, browser: { channel, systemProfile: 'plugin', headless: 'headless' } } })
    const controls = elements(mounted.tree)
    assert.equal(controls.find(node => node.props?.labelKey === 'browser.profile')?.props.checked, DEFAULT_SETTINGS.cookies.persist, `${channel}: sign-in persistence remains configurable`)
    assert.equal(controls.find(node => node.props?.label === 'browser.headless')?.props.value, 'headless', `${channel}: window mode remains configurable`)
  }
  // `auto` resolves to the sidebar carrier, which owns its profile and window.
  for (const channel of ['auto', 'bundled', 'sidebar']) {
    const mounted = await mount({ settings: { ...DEFAULT_SETTINGS, browser: { channel, headless: 'headless' } } })
    assert.equal(elements(mounted.tree).some(node => node.props?.labelKey === 'browser.profile' || node.props?.label === 'browser.headless'), false, `${channel}: carrier-owned profile and window controls are omitted`)
  }
})

test('system browser profile and window changes save their existing settings fields', async () => {
  const settings = { ...DEFAULT_SETTINGS, browser: { channel: 'chrome', systemProfile: 'plugin', headless: 'auto' } }
  for (const [name, find, value, expected] of [
    ['profile', node => node.props?.labelKey === 'browser.profile', false, { cookies: { persist: false } }],
    ['window mode', node => node.props?.label === 'browser.headless', 'headless', { browser: { headless: 'headless' } }],
  ]) {
    const mounted = await mount({ settings })
    const control = elements(mounted.tree).find(find)
    assert.ok(control, `${name} is reachable for a system browser`)
    control.props.onChange(value)
    await tick()
    const writes = mounted.host.calls.filter(call => call.init?.method === 'PUT')
    assert.equal(writes.length, 1)
    assert.deepEqual(JSON.parse(writes[0].init.body), expected)
  }
})

test('delivery validates drafts before saving all fields in one patch', async () => {
  const { host, registration } = await mount({ render: false })
  const form = await renderPanel(() => {
    const tree = registration.Component()
    const editor = elements(tree).find(node => node.type?.name === 'DeliverySettings')
    return editor?.type(editor.props)
  }, host)
  const values = { tool: 'upload_file', args: '{"file":"{path}","size":1}', onFail: 'stop', sites: 'Example.com=upload_site' }
  const event = { preventDefault() {}, currentTarget: { elements: { namedItem: name => ({ value: values[name] }) } } }
  form.props.onSubmit(event)
  assert.equal(host.calls.filter(call => call.init?.method === 'PUT').length, 0)
  values.args = '{"file":"{path}"}'
  form.props.onSubmit(event)
  const [write] = host.calls.filter(call => call.init?.method === 'PUT')
  assert.deepEqual(JSON.parse(write.init.body), {
    delivery: { tool: 'upload_file', args: { file: '{path}' }, onFail: 'stop', sites: { 'example.com': 'upload_site' } },
  })
})


test('cookie diagnostics format expiry in the active locale', async () => {
  const locale = lazyLocale()
  locale.setLocale('ja')
  const expiry = Date.UTC(2026, 11, 1, 12, 29, 8)
  const fetchMock = async (url, init = {}) => {
    if (String(url).includes('/cookie-status')) return { ok: true, status: 200, json: async () => ({ ok: true, status: {
      state: 'cookie-present', applicable: 1, matching: 1, expired: 0, session: 0, persistent: 1,
      secure: 0, secureBlocked: 0, pathBlocked: 0, sameSiteStrict: 0, sameSiteLax: 0, nearestExpiry: expiry,
    }, assessment: { state: 'cookies-sendable', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable' } }) }
    if (String(url) === ROUTE) return { ok: true, status: 200, json: async () => ({ ok: true, settings: DEFAULT_SETTINGS, path: '/tmp/settings.json' }) }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const mounted = await mount({ fetch: fetchMock, render: false, locale: locale.api })
  const root = await renderPanel(mounted.registration.Component, mounted.host, fetchMock)
  const section = elements(root).find(node => node.type?.name === 'CookieDiagnostics')
  assert.ok(section, 'the cookie diagnostics section renders')
  mounted.host.resetComponent()
  const renderCookie = () => section.type(section.props)
  let tree = await renderPanel(renderCookie, mounted.host, fetchMock)
  const form = elements(tree).find(node => node.type === 'form')
  assert.ok(form, 'the cookie diagnostics form renders')
  form.props.onSubmit({ preventDefault() {}, currentTarget: { elements: { namedItem: () => ({ value: 'https://example.com' }) } } })
  tree = await renderPanel(renderCookie, mounted.host, fetchMock)
  const expiryNode = elements(tree).find(node => node.props?.key === 'expiry')
  assert.ok(expiryNode, 'the nearest expiry row renders')
  assert.ok(textOf(expiryNode).join('').includes(new Date(expiry).toLocaleString('ja')), textOf(expiryNode).join(''))
})

test('the panel asks for the settings document and renders its sections', async () => {
  const { tree, host } = await mount()
  const reads = host.calls.filter(call => (call.init?.method ?? 'GET') === 'GET')
  assert.equal(reads.length, 1, 'it loaded the settings exactly once')
  assert.equal(reads[0].url, ROUTE)
  const keys = elements(tree).map(element => element.props.labelKey ?? element.props.titleKey ?? element.props.key).filter(Boolean)
  for (const key of ['browser.channel', 'ui.title', 'actions.title', 'remoteView.enabled']) {
    assert.ok(keys.includes(key), `the panel renders "${key}"`)
  }
  const tablist = elements(tree).find(node => node.props?.role === 'tablist')
  assert.ok(tablist, 'the panel renders the 4-tab navigation bar')
  const general = elements(tree).find(node => node.props?.role === 'tabpanel' && node.props['data-panel'] === 'general')
  const advanced = elements(tree).find(node => node.props?.role === 'tabpanel' && node.props['data-panel'] === 'advanced')
  assert.ok(general && !general.props.hidden, 'general tabpanel is active by default')
  assert.ok(advanced && advanced.props.hidden, 'advanced tabpanel stays hidden until selected')
  const generalKeys = elements(general).map(node => node.props.labelKey ?? node.props.key)
  const advancedKeys = elements(advanced).map(node => node.props.labelKey ?? node.props.key)
  assert.ok(generalKeys.includes('history.enabled'))
  assert.ok(advancedKeys.includes('vision.strategy'))
  assert.ok(advancedKeys.includes('delivery.title'))
})

test('the three action switches render, bound to the settings that back them', async () => {
  const { tree } = await mount()
  const toggles = new Map(
    elements(tree)
      .filter(element => element.props.labelKey !== undefined)
      .map(element => [element.props.labelKey, element.props]),
  )
  for (const [labelKey, value] of [
    ['actions.allowExecute', false],
    ['actions.allowDownload', true],
    ['actions.allowCredentialWrite', true],
  ]) {
    const toggle = toggles.get(labelKey)
    assert.ok(toggle !== undefined, `the panel renders "${labelKey}"`)
    assert.equal(toggle.checked, value, `"${labelKey}" shows the stored value`)
    assert.equal(typeof toggle.onChange, 'function', `"${labelKey}" can be flipped`)
  }
})

test('a switch that is off renders as off — the panel shows what the file says', async () => {
  const settings = { ...DEFAULT_SETTINGS, actions: { allowExecute: false, allowDownload: true, allowCredentialWrite: true } }
  const { tree } = await mount({ settings })
  const toggles = new Map(
    elements(tree)
      .filter(element => element.props.labelKey !== undefined)
      .map(element => [element.props.labelKey, element.props]),
  )
  assert.equal(toggles.get('actions.allowExecute').checked, false)
})

test('a document from an older host, with no action section, still renders', async () => {
  // The failure this guards, reproduced exactly: after an update without a restart the client
  // bundle is new while the host is old, so the document it serves has no `actions`. Reading
  // `settings.actions.allowExecute` off that threw, and the throw took the whole panel with it —
  // the section did not show stale values, it refused to open.
  const legacy = { ...DEFAULT_SETTINGS }
  delete legacy.actions
  const { tree } = await mount({ settings: legacy })

  const toggles = new Map(
    elements(tree)
      .filter(element => element.props.labelKey !== undefined)
      .map(element => [element.props.labelKey, element.props]),
  )
  for (const labelKey of ['actions.allowExecute', 'actions.allowDownload', 'actions.allowCredentialWrite']) {
    assert.ok(toggles.has(labelKey), `the panel still renders "${labelKey}"`)
    assert.equal(toggles.get(labelKey).checked, true, `"${labelKey}" falls back to the host's behaviour: on`)
  }
  // And the sections that were always there are unharmed.
  assert.ok(toggles.has('history.enabled'), 'the rest of the panel renders too')
})

test('telemetry recording is on by default and its switch writes only the telemetry field', async () => {
  const legacy = { ...DEFAULT_SETTINGS }
  delete legacy.telemetry
  for (const settings of [DEFAULT_SETTINGS, legacy]) {
    const mounted = await mount({ settings, render: false })
    const root = await renderPanel(mounted.registration.Component, mounted.host)
    const section = elements(root).find(node => node.type?.name === 'TelemetryDiagnostics')
    assert.ok(section, 'the telemetry section is mounted')
    const tree = await renderPanel(() => section.type(section.props), mounted.host)
    const toggle = elements(tree).find(element => element.props.labelKey === 'telemetry.enabled')?.props
    assert.ok(toggle !== undefined, 'the local-only telemetry switch is rendered')
    assert.equal(toggle.checked, true)
    await toggle.onChange(false)
    const writes = mounted.host.calls.filter(call => call.init?.method === 'PUT')
    assert.equal(writes.length, 1)
    assert.deepEqual(JSON.parse(writes[0].init.body), { telemetry: { enabled: false } })
  }
})

test('flipping a switch sends exactly that patch', async () => {
  const { tree, host } = await mount()
  // Element props, not the element: `h(Toggle, {…})` keeps everything on `props`.
  const toggle = elements(tree).find(element => element.props.labelKey === 'actions.allowDownload')?.props
  assert.ok(toggle !== undefined, 'the switch is rendered')

  await toggle.onChange(false)
  const writes = host.calls.filter(call => call.init !== undefined && call.init.method === 'PUT')
  assert.equal(writes.length, 1, 'one write, not a burst')
  assert.equal(writes[0].url, ROUTE)
  assert.deepEqual(JSON.parse(writes[0].init.body), { actions: { allowDownload: false } })
})

test('the panel service is published even when the host offers no sidebar service', async () => {
  const { panel } = await mount()
  assert.ok(panel !== undefined, 'the API is published on the global the bridge calls')
  assert.equal(typeof panel.openPanel, 'function')
  assert.ok(panel.panelProtocol >= 3, 'the bridge can verify the renderer understands logical view identity')
  // And a call names the missing service instead of throwing into the bridge's evaluate.
  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.ok, false)
  assert.match(String(verdict.reason), /sidebar service/)
})

test('opening a panel names the calling conversation and never the on-screen one', async () => {
  const { calls, service } = recordingSidebar()
  const { panel } = await mount({
    sidebarRight: service,
    document: documentWith(makeStrip('session-a')),
  })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.ok, true)
  assert.equal(verdict.created, true, 'the panel had no guest, so a tab was placed')

  assert.equal(calls.length, 1, 'exactly one navigation')
  const [method, sessionId, kind, options] = calls[0]
  assert.equal(method, 'openTabIn', 'the conversation-scoped call is the one used')
  assert.equal(sessionId, 'session-a', 'the call carries the CALLING conversation id')
  assert.equal(kind, 'browser')
  // Field by field: the options object is built inside the bundle's own realm, so a deep compare
  // against a host-realm literal fails on the prototype rather than on the contents — the same
  // cross-realm caveat the exports.inject assertion above carries.
  assert.equal(options.params.url, 'https://example.com/', 'the address rides along to the shell')
  assert.ok(!calls.some(call => call[0] === 'openTab'), 'the on-screen variant is never called')
})

test('the panel lookup never leaves the calling conversation subtree', async () => {
  const { calls, service } = recordingSidebar()
  // Two conversations have sidebars at once, which is the normal state of the shell. The guest
  // that exists belongs to the OTHER one.
  const { panel } = await mount({
    sidebarRight: service,
    document: documentWith(makeStrip('session-a'), makeStrip('session-b', [77])),
  })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.guestId, null, 'session-b\'s guest is not handed to session-a')
  assert.equal(calls.length, 1, 'session-a still opens its own panel')
  assert.equal(calls[0][1], 'session-a')

  // And the other direction reads its own guest without navigating at all.
  const own = panel.panelGuest('session-b')
  assert.equal(own.guestId, 77, 'session-b reads its own guest')
  assert.equal(calls.length, 1, 'reading an existing guest navigates nothing')
})

test('a conversation that already holds the page is never mistaken for an unmounted one', async () => {
  // The shell deduplicates a page kind, so a second request leaves the tab count unchanged. Reading
  // "the count did not grow" as "this conversation has no sidebar" refused to drive a page that was
  // right there — the "it will not reopen what it already opened" report, worst on exactly the
  // second open of an address, which is when a human expects the fastest answer.
  const { service } = recordingSidebar()
  const { panel } = await mount({
    sidebarRight: service,
    document: documentWith(makeStrip('session-a')),
  })

  const first = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(first.ok, true, 'the first call succeeds')
  assert.equal(first.created, true, 'and reports that it placed the tab')

  const second = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(second.ok, true, 'the second call is NOT refused')
  assert.equal(second.created, false, 'and reports that nothing new was placed')
})

test('a bound start-page tab is aimed through the shell instead of awaited', async () => {
  const calls = []
  let tabs = []
  const service = {
    tabsIn: () => tabs,
    openTabIn: (...args) => {
      calls.push(['openTabIn', ...args])
      if (tabs.length === 0) tabs = [{ id: 'tab:browser', kind: 'browser', contentId: 'sidebar://browser/1' }]
    },
    openTab: (...args) => { calls.push(['openTab', ...args]) },
    navigateTabIn: (...args) => { calls.push(['navigateTabIn', ...args]); return true },
  }
  const { panel } = await mount({ sidebarRight: service, document: documentWith(makeStrip('session-a')) })

  const first = panel.openPanel('session-a', 'https://example.com/', { viewId: 'view-1' })
  assert.equal(first.ok, true)
  assert.equal(first.created, true, 'the bound view placed its tab')

  const second = panel.openPanel('session-a', 'https://example.com/next', { viewId: 'view-1' })
  assert.equal(second.ok, true, 'the bound tab with no guest is not a timeout')
  assert.equal(second.created, false, 'no second tab is created')
  assert.equal(second.navigating, true, 'the host is asked to initialize the existing tab')
  const navigation = calls.find(call => call[0] === 'navigateTabIn')
  assert.ok(navigation !== undefined, 'the shell navigation face is used')
  assert.equal(navigation[1], 'session-a', 'aimed at the calling conversation')
  assert.equal(navigation[2], 'tab:browser', 'and at the bound tab itself')
  assert.equal(navigation[3].params.url, 'https://example.com/next', 'carrying the requested address')
  assert.ok(!calls.some(call => call[0] === 'openTab'), 'never the on-screen variant')
})

test('a shell without the navigation face names the bound start-page refusal', async () => {
  const calls = []
  let tabs = []
  const service = {
    tabsIn: () => tabs,
    openTabIn: (...args) => {
      calls.push(['openTabIn', ...args])
      if (tabs.length === 0) tabs = [{ id: 'tab:browser', kind: 'browser', contentId: 'sidebar://browser/1' }]
    },
  }
  const { panel } = await mount({ sidebarRight: service, document: documentWith(makeStrip('session-a')) })
  panel.openPanel('session-a', 'https://example.com/', { viewId: 'view-1' })
  const second = panel.openPanel('session-a', 'https://example.com/next', { viewId: 'view-1' })
  assert.equal(second.ok, false)
  assert.match(String(second.reason), /cannot initialize a bound start-page tab/)
})

test('a bound start-page tab refuses an unaccepted shell navigation', async () => {
  for (const accepted of [false, undefined]) {
    let tabs = []
    let opened = 0
    const service = {
      tabsIn: () => tabs,
      openTabIn: () => {
        opened++
        tabs = [{ id: 'tab:browser', kind: 'browser', contentId: 'sidebar://browser/1' }]
      },
      navigateTabIn: () => accepted,
    }
    const { panel } = await mount({ sidebarRight: service, document: documentWith(makeStrip('session-a')) })
    assert.equal(panel.openPanel('session-a', 'https://example.com/', { viewId: 'view-1' }).ok, true)

    const refused = panel.openPanel('session-a', 'https://example.com/next', { viewId: 'view-1' })
    assert.equal(refused.ok, false, `a ${String(accepted)} reply must not report navigation success`)
    assert.match(String(refused.reason), /cannot initialize a bound start-page tab/)
    assert.notEqual(refused.navigating, true)
    assert.equal(refused.tabId, 'tab:browser', 'the original tab remains available for recovery')
    assert.equal(opened, 1, 'a refusal does not create another tab')
  }
})

test('a binding whose native tab is gone is reported, not silently replaced', async () => {
  // After a restart the bound native tab is gone. The panel reports the closed tab instead of opening
  // a second one behind the binding; the readiness transaction owns recovery.
  let tabs = []
  let opened = 0
  const service = {
    tabsIn: () => tabs,
    openTabIn: (_session, kind, options) => {
      opened++
      tabs = [{ id: `tab:browser-${opened}`, kind: 'browser', contentId: String(options?.params?.url ?? '') }]
    },
    navigateTabIn: () => false,
  }
  const { panel } = await mount({ sidebarRight: service, document: documentWith(makeStrip('session-a')) })
  assert.equal(panel.openPanel('session-a', 'https://example.com/', { viewId: 'view-1' }).ok, true)
  assert.equal(opened, 1)

  tabs = [{ id: 'tab:after-restart', kind: 'browser', contentId: 'sidebar://browser/9' }]
  const refused = panel.openPanel('session-a', 'https://example.com/next', { viewId: 'view-1' })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /native tab for this browser view was closed/)
  assert.equal(opened, 1, 'no replacement tab is opened behind the binding')
})

test('the walk up stops at this conversation, never reaching the shell root', async () => {
  // Measured on the running shell: a GitHub login page opened in a DIFFERENT conversation was
  // reported as this one's guest, because the walk up to the first ancestor holding a guest reached
  // the application root — where every conversation's panel is mounted, hidden ones included.
  const { calls, service } = recordingSidebar()
  const { panel } = await mount({
    sidebarRight: service,
    document: makeShellTree({
      own: { sessionId: 'session-a', guestIds: [] },        // this conversation has no page yet
      other: { sessionId: 'session-b', guestIds: [99] },    // a neighbour has one
    }),
  })

  const seen = panel.panelGuest('session-a')
  assert.equal(seen.panel, true, 'this conversation\'s sidebar is found')
  assert.equal(seen.guestId, null, 'and the neighbour\'s guest is NOT reported as this one\'s')
  assert.notEqual(seen.guestId, 99)

  // Opening a panel must not navigate the neighbour's guest either.
  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.guestId, null, 'no foreign guest is handed back')
  assert.equal(calls.length, 1, 'it placed its own tab')
  assert.equal(calls[0][1], 'session-a', 'naming its own conversation')
})

test('a conversation whose surface was never minted is refused by name, not driven', async () => {
  // `openTabIn` SILENTLY ignores a conversation the shell has never shown, so its returning cannot
  // be read as success. `tabsIn` is what proves a tab landed, and this is the case where it did
  // not — reported with what the lookup actually found, so the reason is actionable.
  const { calls, service } = recordingSidebar(0)
  const { panel } = await mount({
    sidebarRight: service,
    document: documentWith(makeStrip('session-other')),
  })

  const verdict = panel.openPanel('session-a', 'https://example.com/')
  assert.equal(verdict.ok, false)
  assert.match(String(verdict.reason), /not mounted/)
  assert.equal(calls.length, 1, 'it tried exactly once')
  assert.equal(calls[0][0], 'openTabIn', 'through the conversation-scoped call, never the on-screen one')
  assert.equal(verdict.found.wanted, 'session-a')
  assert.deepEqual([...verdict.found.owners], ['session-other'], 'and it reports what it did find')
})

test('a non-conversation owner is refused before any lookup', async () => {
  const { calls, service } = recordingSidebar()
  const { panel } = await mount({ sidebarRight: service, document: documentWith(makeStrip('session-a')) })

  for (const owner of ['anonymous', 'default', '', undefined]) {
    const verdict = panel.openPanel(owner, 'https://example.com/')
    assert.equal(verdict.ok, false, `${String(owner)} is refused`)
    assert.equal(verdict.guestId, null)
  }
  assert.equal(calls.length, 0, 'no navigation is attempted for an unidentifiable caller')
})

test('interactive settings controls expose keyboard and assistive-technology contracts', async () => {
  const { tree, host } = await mount()
  const all = elements(tree)
  const toggle = all.find(node => node.type?.name === 'Toggle')
  assert.ok(toggle, 'a switch component renders')
  const toggleTree = toggle.type(toggle.props)
  const input = elements(toggleTree).find(node => node.type === 'input')
  assert.equal(input.props.type, 'checkbox')
  assert.equal(input.props.role, 'switch')
  assert.equal(typeof input.props['aria-label'], 'string')
  assert.notEqual(input.props['aria-label'], '')

  const dropdown = all.find(node => node.type?.name === 'Dropdown')
  assert.ok(dropdown, 'a dropdown component renders')
  const dropdownTree = dropdown.type(dropdown.props)
  const button = elements(dropdownTree).find(node => node.type === 'button')
  assert.equal(button.props['aria-haspopup'], 'listbox')
  assert.equal(typeof button.props['aria-label'], 'string')
  assert.equal(typeof button.props.onKeyDown, 'function', 'keyboard operation stays attached')

  const changed = []
  const renderDropdown = () => dropdown.type({ ...dropdown.props, onChange: value => changed.push(value) })
  let keyboardTree = await renderPanel(renderDropdown, host)
  let keyboardButton = elements(keyboardTree).find(node => node.type === 'button')
  keyboardButton.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  keyboardTree = await renderPanel(renderDropdown, host)
  keyboardButton = elements(keyboardTree).find(node => node.type === 'button')
  assert.equal(keyboardButton.props['aria-expanded'], 'true', 'Enter opens the listbox')
  keyboardButton.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  keyboardButton.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  keyboardTree = await renderPanel(renderDropdown, host)
  assert.ok(changed.length <= 1, 'keyboard commit happens at most once')
  assert.ok(!elements(keyboardTree).some(node => node.props?.role === 'listbox'), 'commit closes the listbox')

  const css = readFileSync(new URL('../src/client/settings/panel-css.ts', import.meta.url), 'utf8')
  assert.match(css, /:focus-visible/, 'keyboard focus remains visible in the settings panel')
})
