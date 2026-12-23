// The settings panel, actually executed.
//
// The bundle is a ModuleLoader entry that reaches for `react`, `ctx.slots` and `ctx.locale`
// and then renders a tree of elements. Nothing in the suite touched it before: the panel could
// throw on render, drop a section, or send the wrong patch, and every test stayed green — and a
// panel that silently loses a section is exactly how three dead settings shipped once.
//
// So this loads the real bundle in a VM, hands it a minimal host, renders the registered
// component, and checks the switches it produces and the patch it sends when one is flipped.
// What it does NOT verify is the host's own integration (real React, the real slot registry);
// that only a running DSH can show, which is stated here so nobody reads more into it.

/** The address the panel must receive for a real page: the same-origin guest proxy form. */
export const proxied = (url, sessionId) =>
  `http://127.0.0.1:1/dsh-builtin-browser/browser-view/guest?u=${encodeURIComponent(url)}&s=${encodeURIComponent(String(sessionId ?? ''))}`
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { stripTypeScriptTypes } from 'node:module'
import { clientBundle, settingsPanelBundle } from './client-build.mjs'
export { clientBundle }

export const initializationSource = stripTypeScriptTypes(readFileSync(new URL('../../src/client/browser/initialization.ts', import.meta.url), 'utf8'))
export const { createBrowserInitializationJournal, createBrowserInitializationReader } = await import(`data:text/javascript;base64,${Buffer.from(initializationSource).toString('base64')}`)

export const { DEFAULT_SETTINGS } = await import('../../lib/host/settings-store.js')

export const SOURCE = settingsPanelBundle()
export const ROUTE = '/dsh-builtin-browser/settings'

/**
 * The fetch the bundle sees. It has to live here rather than on `globalThis`: the bundle runs
 * in its own VM realm with its own globals, so patching the host's would have gone unnoticed.
 */
export let activeFetch = async () => ({ ok: false, status: 500, json: async () => ({}) })

/**
 * The document the bundle sees while it runs.
 *
 * The conversation panel service reads the shell's sidebar out of the page, so a test that
 * exercises it has to be able to present one. Every access is forwarded rather than captured,
 * because the sandbox is a separate realm and a method captured at load time would go stale the
 * moment a test swaps the document.
 */
/**
 * A document complete enough for the bundle's own page work: the stylesheet step (`getElementById`,
 * `createElement`, `head.appendChild`) and the sidebar lookup the conversation panel service makes.
 * An incomplete one is worse than none — the bundle's `typeof document` guard passes, and the
 * failure then surfaces as a missing method rather than as "no page here".
 */
export function makeDocument(overrides = {}) {
  /**
   * A minimal element: enough for code that BUILDS a tree rather than parsing one.
   *
   * The live-view panel creates its nodes and keeps references, so it needs attributes, children,
   * text and listeners — not markup parsing or query lookups. Returning `{}` made every one of those
   * throw, which surfaced as "setAttribute is not a function" rather than as anything to do with the
   * panel's behaviour.
   */
  const element = (tag = 'div') => {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      hidden: false,
      children: [],
      attributes: new Map(),
      listeners: new Map(),
      setAttribute(name, value) { node.attributes.set(String(name), String(value)) },
      getAttribute(name) { return node.attributes.get(String(name)) ?? null },
      removeAttribute(name) { node.attributes.delete(String(name)) },
      appendChild(child) { node.children.push(child); return child },
      // The live-view panel puts its bridge notice above the header. A fake without this made the
      // failure look like "the entry is broken" rather than "the fixture is incomplete".
      insertBefore(child, before) {
        const at = node.children.indexOf(before)
        if (at === -1) node.children.unshift(child)
        else node.children.splice(at, 0, child)
        return child
      },
      removeChild(child) { const at = node.children.indexOf(child); if (at !== -1) node.children.splice(at, 1); return child },
      parentNode: undefined,
      addEventListener(type, handler) {
        const list = node.listeners.get(type) ?? []
        list.push(handler)
        node.listeners.set(type, list)
      },
      removeEventListener(type, handler) {
        const list = node.listeners.get(type) ?? []
        node.listeners.set(type, list.filter(entry => entry !== handler))
      },
      /** Fire a listener the way a real event would, so a test can drive the panel. */
      dispatch(type, event = {}) {
        for (const handler of node.listeners.get(type) ?? []) handler({ type, ...event })
      },
      remove() {},
      querySelector() { return null },
      querySelectorAll() { return [] },
    }
    return node
  }
  return {
    body: element('body'),
    documentElement: element('html'),
    head: { appendChild: () => {} },
    getElementById: () => null,
    createElement: tag => element(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    visibilityState: 'visible',
    ...overrides,
  }
}

export let activeDocument = makeDocument()

/**
 * The sandbox the bundle last ran in.
 *
 * A contextified sandbox IS that realm's `globalThis`, so anything the bundle publishes globally
 * (the conversation panel service does) is readable here as a property of this object. Without
 * it the test could not see the API at all: the bundle runs in its own realm on purpose.
 */
export let activeSandbox = null

/** Load the bundle the way the host's ModuleLoader does, and return its factory. */
export function bundleFactory(timers) {
  let factory
  const sandbox = {
    window: { __ModuleLoader__: { load: (spec) => { factory = spec.factory } } },
    console,
    URL,
    AbortController,
    setTimeout: timers?.setTimeout ?? setTimeout,
    clearTimeout: timers?.clearTimeout ?? clearTimeout,
    ...timers?.setInterval === undefined ? {} : {
      setInterval: timers.setInterval,
      clearInterval: timers.clearInterval ?? (() => {}),
    },
    queueMicrotask,
    fetch: (...args) => activeFetch(...args),
    document: {
      get body() { return activeDocument.body },
      get head() { return activeDocument.head },
      get documentElement() { return activeDocument.documentElement },
      // Forwarded rather than captured, like the rest: the live-view panel listens for
      // visibilitychange and reads `visibilityState`, and a test swaps the document between cases.
      get visibilityState() { return activeDocument.visibilityState ?? 'visible' },
      addEventListener: (type, handler) => activeDocument.addEventListener?.(type, handler),
      removeEventListener: (type, handler) => activeDocument.removeEventListener?.(type, handler),
      getElementById: (id) => activeDocument.getElementById(id),
      createElement: (tag) => activeDocument.createElement(tag),
      querySelector: (selector) => activeDocument.querySelector(selector),
      querySelectorAll: (selector) => activeDocument.querySelectorAll(selector),
    },
  }
  activeSandbox = sandbox
  vm.runInNewContext(SOURCE, sandbox, { filename: 'lib/client.js' })
  assert.ok(typeof factory === 'function', 'the bundle registered a factory')
  return factory
}

/**
 * A host stub just real enough to render: hooks that keep state across passes, `createElement`
 * that keeps the tree as data, and a fetch that records every call.
 */
export function makeHost(settings) {
  const calls = []
  const hooks = []
  const pendingEffects = []
  let cursor = 0
  let dirty = false

  const sameDeps = (a, b) => a !== undefined && b !== undefined
    && a.length === b.length && a.every((value, index) => value === b[index])
  const slotFor = (kind) => {
    const index = cursor++
    if (hooks[index] === undefined) hooks[index] = { kind }
    return hooks[index]
  }

  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: (initial) => {
      const entry = slotFor('state')
      if (!('value' in entry)) entry.value = initial
      return [entry.value, (next) => {
        entry.value = typeof next === 'function' ? next(entry.value) : next
        dirty = true
      }]
    },
    // `useRef` is the fourth hook the bundle destructures. A mock without it failed as
    // "useRef is not a function" inside whichever component happened to call it first, which reads
    // like a defect in the panel rather than a gap in this harness.
    useRef: (initial) => {
      const entry = slotFor('ref')
      if (!('current' in entry)) entry.current = initial
      return entry
    },
    // Cached by deps, and that is load-bearing: `useEffect(() => load(), [load])` runs ONCE in
    // React because `useCallback(…, [])` hands back the same reference while its deps hold. A
    // mock returning a fresh closure each pass made the panel fetch its settings once per
    // pass — which is not what the panel does, and would have hidden a real double fetch.
    useCallback: (fn, deps) => {
      const entry = slotFor('callback')
      if (entry.fn !== undefined && sameDeps(entry.deps, deps)) return entry.fn
      entry.fn = fn
      entry.deps = deps
      return fn
    },
    // An effect with no deps list runs after EVERY render, as React specifies.
    useEffect: (effect, deps) => {
      const entry = slotFor('effect')
      const changed = deps === undefined || !sameDeps(entry.deps, deps)
      entry.deps = deps
      if (changed) pendingEffects.push(effect)
    },
  }
  const requireFn = (id) => {
    if (id === 'react') return react
    throw new Error(`the panel required "${id}"`)
  }
  const fetchMock = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ ok: true, settings, path: '/tmp/settings.json' }) }
  }
  return {
    calls,
    requireFn,
    fetchMock,
    pendingEffects,
    reset: () => { cursor = 0 },
    resetComponent: () => { hooks.length = 0; pendingEffects.length = 0; cursor = 0; dirty = false },
    takeDirty: () => { const value = dirty; dirty = false; return value },
  }
}

/** Render the registered component until a render stops changing state. */
export async function renderPanel(Component, host, fetchOverride) {
  activeFetch = fetchOverride ?? host.fetchMock
  let tree
  for (let pass = 0; pass < 5; pass += 1) {
    host.reset()
    tree = Component()
    for (const effect of host.pendingEffects.splice(0)) effect()
    await new Promise(resolve => setTimeout(resolve, 0))
    if (!host.takeDirty()) break
  }
  return tree
}

/** Every element in the tree, depth first. */
export function elements(node, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) elements(child, found)
    return found
  }
  if (node === null || typeof node !== 'object') return found
  found.push(node)
  elements(node.children, found)
  return found
}

/** Wire the bundle up to a host and render it. */
export async function mount(options = {}) {
  const settings = options.settings ?? DEFAULT_SETTINGS
  if (options.document !== undefined) activeDocument = options.document
  if (options.fetch !== undefined) activeFetch = options.fetch
  const host = makeHost(settings)
  const exports = bundleFactory(options.timers)(host.requireFn)
  // These tests exercise the Desktop surface unless a test says otherwise: Desktop presence is the
  // preload object, and the bridge / extension / host-patch rows only exist there. The two
  // `dshDesktop=undefined|null` cases assign their own value right after mounting.
  // Desktop presence is read as `globalThis.dshDesktop`; the sandbox keeps `window` as a mirror, so
  // both are seeded and both are cleared by the tests that exercise a non-Desktop surface.
  if (activeSandbox.dshDesktop === undefined) activeSandbox.dshDesktop = {}
  if (activeSandbox.window !== undefined && activeSandbox.window.dshDesktop === undefined) activeSandbox.window.dshDesktop = {}

  let registration
  // The bundle now registers TWO slots: the settings section and the on-demand
  // reference entry on the composer tool row. Keep both so tests can assert
  // each surface, and keep `registration` pointing at the settings section the
  // existing panel tests render.
  const registrations = []
  const cleanups = []
  const addCleanup = (value) => { if (typeof value === 'function') cleanups.push(value) }
  const ctx = {
    effect: (fn) => { addCleanup(fn()) },
    locale: options.locale ?? { register: () => {}, bind: () => (key) => key },
    slots: {
      inject: (_name, fn) => fn(),
      register: (spec, Component) => {
        registrations.push({ spec, Component })
        if (spec.name === 'settings.section') registration = { spec, Component }
      },
    },
    // The panel service waits for `sidebarRight`. A host that never provides one leaves the
    // service unbound and the API names that when called — which is the shape every settings test
    // here runs in, and also what an older composition looks like.
    //
    // Each service is dispatched by name, so a host that offers one and not the other is
    // expressible: that is the case the two separate `inject` calls in the bundle exist for.
    inject: (names, fn) => {
      const scope = { effect: (run) => { addCleanup(run()) } }
      let bound = false
      if (names.includes('sidebarBrowserInitialization') && options.initializationReader !== undefined) {
        scope.sidebarBrowserInitialization = options.initializationReader
        bound = true
      }
      if (names.includes('sidebarRight') && options.sidebarRight !== undefined) {
        scope.sidebarRight = options.sidebarRight
        bound = true
      }
      if (names.includes('uiWorkspace') && options.uiWorkspace !== undefined) {
        scope.uiWorkspace = options.uiWorkspace
        bound = true
      }
      if (bound) fn(scope)
    },
  }
  exports.apply(ctx)
  assert.ok(registration !== undefined, 'apply() registered a settings section')
  assert.equal(registration.spec.name, 'settings.section')
  const dispose = () => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  }

  // `render: false` stops after apply. A test that renders a component of its own must use the SAME
  // host: the bundle's `react` object is captured from the host it was loaded with, so a second host
  // records no hooks at all — and the failure looks like "the effect never ran" rather than like a
  // harness mix-up.
  if (options.render === false) return { tree: undefined, host, exports, registration, registrations, panel: activeSandbox.__dshBuiltinBrowser, dispose }

  // A test that supplies its own fetch keeps it: the watch panel's probe resolves across the render
  // loop, so clobbering the hook mid-test would hide the very requests the test is about.
  const tree = await renderPanel(registration.Component, host, options.fetch)
  return { tree, host, exports, registration, registrations, panel: activeSandbox.__dshBuiltinBrowser, dispose }
}

export function makeStrip(sessionId, guests = []) {
  const views = guests.map(id => ({
    getWebContentsId: () => id,
    getBoundingClientRect: () => ({ width: 320, height: 200 }),
    getURL: () => 'https://example.com/',
  }))
  return {
    __reactFiber$test: { memoizedProps: { sessionId }, return: null },
    querySelectorAll: (selector) => (selector === 'webview' ? views : []),
    parentElement: null,
  }
}

export function documentWith(...strips) {
  return makeDocument({
    querySelectorAll: (selector) => (selector === '[class*=_tabStrip]' ? strips : []),
  })
}

export function makeShellTree({ own, other }) {
  // `appendChild` accepts and ignores: the live-view panel mounts itself on `document.body`, and
  // this fixture's body is a hand-built shape that only answers sidebar queries. Accepting the
  // append keeps the bundle's mount step from failing without adding a node to the shell tree.
  const body = { appendChild: child => child }
  const panelOf = (sessionId, guestIds) => {
    const views = guestIds.map(id => ({
      getWebContentsId: () => id,
      getBoundingClientRect: () => ({ width: 100, height: 100 }),
      getURL: () => 'about:blank',
    }))
    const strip = {
      __reactFiber$t: { memoizedProps: { sessionId }, return: null },
      querySelectorAll: () => [],
      parentElement: null,
    }
    const panel = {
      parentElement: null,
      querySelectorAll: (selector) => {
        if (selector === '[class*=_tabStrip]') return [strip]
        if (selector === 'webview') return views
        return []
      },
    }
    strip.parentElement = panel
    return panel
  }
  const ownPanel = panelOf(own.sessionId, own.guestIds ?? [])
  const otherPanel = panelOf(other.sessionId, other.guestIds ?? [])
  const panels = [ownPanel, otherPanel]
  const root = {
    parentElement: body,
    querySelectorAll: (selector) => panels.flatMap(panel => panel.querySelectorAll(selector)),
  }
  ownPanel.parentElement = root
  otherPanel.parentElement = root
  return makeDocument({
    body,
    querySelectorAll: (selector) => (selector === '[class*=_tabStrip]'
      ? panels.flatMap(panel => panel.querySelectorAll(selector))
      : []),
  })
}

export function recordingSidebar(placed = 1) {
  const calls = []
  let tabs = []
  return {
    calls,
    get tabs() { return tabs },
    service: {
      // Public method, and the only proof that a placed tab actually landed.
      tabsIn: () => tabs,
      openTabIn: (...args) => {
        calls.push(['openTabIn', ...args])
        const kind = args[1]
        // The shell DEDUPLICATES a page kind: a second request for one the conversation already
        // holds reveals that tab instead of adding another. A fake that always appended would hide
        // the very case this suite now guards.
        if (placed > 0 && !tabs.some(tab => tab.kind === kind)) {
          tabs = [...tabs, { id: `tab:${kind}`, kind }]
        }
      },
      // The on-screen variant. Nothing may call it: it acts on the conversation the shell is
      // displaying, which is the entire class of bug this service exists to remove.
      openTab: (...args) => { calls.push(['openTab', ...args]) },
    },
  }
}

export function rc5Tree() {
  class Node {
    constructor(tag, attributes = {}, children = []) {
      this.tag = tag; this.attributes = attributes; this.children = children
      for (const child of children) child.parentElement = this
    }
    getAttribute(name) { return this.attributes[name] ?? null }
    /**
     * Accept a child WITHOUT recording it in `children`.
     *
     * The live-view panel mounts itself on `document.body`. This fixture's `children` is the
     * shell-shaped tree that `querySelectorAll` walks, so recording the panel there would feed a
     * non-Node into `matches()` and change what every sidebar lookup sees. A real DOM accepts the
     * append and the panel is simply part of the page; here the append is accepted and ignored,
     * which keeps the fixture describing the shell and nothing else.
     */
    appendChild(child) { return child }
    matches(selector) {
      return selector.split(',').some(raw => {
        const item = raw.trim()
        if (item === this.tag) return true
        if (item === '[class*=_tabStrip]') return (this.attributes.class ?? '').includes('_tabStrip')
        const match = /^\[([^=\]]+)(?:=["']?([^"'\]]+)["']?)?\]$/.exec(item)
        return match !== null && (match[2] === undefined ? match[1] in this.attributes : this.getAttribute(match[1]) === match[2])
      })
    }
    querySelectorAll(selector) { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]) }
    closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null }
    contains(other) { for (let node = other; node; node = node.parentElement) if (node === this) return true; return false }
  }
  const guest = (sessionId, id, tabId) => {
    const view = new Node('webview')
    view.getWebContentsId = () => id
    view.getBoundingClientRect = () => ({ width: 100, height: 100 })
    view.getURL = () => `https://page${id}.example/`
    const header = new Node('button', { role: 'tab', 'data-dockkit-tab': tabId })
    const strip = new Node('div', { class: '_tabStrip_fixture', 'data-dockkit-strip': '' }, [header])
    strip.__reactFiber$fixture = { memoizedProps: { sessionId }, return: null }
    return new Node('div', { 'data-dockkit-pane': `pane${id}` }, [strip, new Node('div', { 'data-sidebar-right-tab': tabId }, [view])])
  }
  // rc.5 has BOTH SessionView and SidebarPanel session markers (installed client.js:
  // 1704 and 1529), not a single owning element. All panes live inside the latter.
  const ownPanel = new Node('div', { 'data-sidebar-right-session': 'session-a', 'data-sidebar-right-panel': 'push' }, [guest('session-a', 11, 'tab1'), guest('session-a', 12, 'tab2')])
  const own = new Node('div', { 'data-sidebar-right-session': 'session-a' }, [ownPanel])
  const foreign = new Node('div', { 'data-sidebar-right-session': 'session-b' }, [guest('session-b', 99, 'tab1')])
  const body = new Node('body', {}, [own, foreign])
  return { document: makeDocument({ body, querySelectorAll: selector => body.querySelectorAll(selector) }), own, ownPanel, foreign, body, Node, guest }
}

export function revealingSidebar({ expanded = false, tabs = [{ id: 'tab:browser', kind: 'browser' }], onScreen = 'session-a' } = {}) {
  const state = { expanded, expandCalls: 0, focusCalls: [], placementCalls: [] }
  const held = [...tabs]
  return {
    state,
    service: {
      // The shell's own answer to "which conversation is displayed". Pass `onScreen: null` to model
      // a shell that will not say, which both callers must treat as "not this conversation".
      screen: () => (onScreen === null ? undefined : { sessionId: onScreen, surface: {} }),
      tabsIn: () => held,
      openTabIn: (sessionId, kind, options) => {
        state.placementCalls.push([sessionId, kind, options])
        // The shell records the page and DEDUPLICATES by kind; a stub that never recorded it
        // would make every placement look like a conversation whose surface was never minted.
        if (!held.some(tab => tab.kind === kind)) held.push({ id: `tab:${kind}`, kind })
      },
      isExpanded: () => state.expanded,
      toggleExpanded: () => {
        state.expandCalls += 1
        state.expanded = !state.expanded
      },
      focus: (id) => { state.focusCalls.push(id) },
    },
  }
}

export function transactionFixture() {
  const fixture = managedSidebar({ attach: false })
  const listeners = new Set()
  const journal = createBrowserInitializationJournal({ onChange: () => { for (const listener of listeners) listener() } })
  const reader = createBrowserInitializationReader(
    (_owner, tab) => journal.get(tab),
    listener => { listeners.add(listener); return () => listeners.delete(listener) },
    (_owner, tab) => {
      const page = fixture.pages.get(tab)
      return page?.ready ? { url: page.url, guestId: String(page.guestId) } : undefined
    },
  )
  const open = fixture.service.openTabIn
  fixture.service.openTabIn = (...args) => {
    open(...args)
    const tab = fixture.tabs.at(-1)
    journal.begin({ sessionId: args[0], tabId: tab.id, occurrenceId: 'mount-1', navigationRevision: 1, url: tab.params.url })
  }
  return { ...fixture, journal, reader, listeners }
}

export function managedSidebar({ existing = [], attach = true } = {}) {
  const fixture = rc5Tree()
  fixture.ownPanel.children = []
  const pages = new Map()
  const tabs = []
  const calls = { opened: [], focused: [], expanded: 0 }
  let expanded = false
  let sequence = 100
  const add = (id, guestId, url, ready = true) => {
    const pane = fixture.guest('session-a', guestId, id)
    pane.parentElement = fixture.ownPanel
    fixture.ownPanel.children.push(pane)
    const view = pane.querySelectorAll('webview')[0]
    const page = { id, guestId, url, ready, visible: pages.size === 0, pane, view }
    view.getWebContentsId = () => page.ready ? page.guestId : 0
    view.getURL = () => page.url
    view.getBoundingClientRect = () => ({ width: page.visible ? 100 : 0, height: page.visible ? 100 : 0 })
    pages.set(id, page)
    tabs.push({ id, kind: 'browser', params: { url } })
    return page
  }
  for (const entry of existing) add(entry.id, entry.guestId, entry.url, entry.ready ?? true)
  return {
    fixture, pages, tabs, calls, add,
    service: {
      screen: () => ({ sessionId: 'session-a' }),
      tabsIn: owner => owner === 'session-a' ? tabs : [],
      openTabIn: (owner, kind, options) => {
        calls.opened.push([owner, kind, options])
        sequence += 1
        add(`native-${sequence}`, sequence, options?.params?.url ?? '', attach)
      },
      isExpanded: () => expanded,
      toggleExpanded: () => { calls.expanded += 1; expanded = !expanded },
      focus: id => {
        calls.focused.push(id)
        for (const page of pages.values()) page.visible = page.id === id
      },
    },
  }
}

export function recordingWorkspace() {
  const calls = []
  return {
    calls,
    service: {
      openSession: (sessionId) => { calls.push(sessionId) },
    },
  }
}

export function watchHostFetch({ enabled = false, bridge } = {}) {
  const asked = []
  const fetchMock = async url => {
    asked.push(String(url))
    if (String(url).includes('/browser-view/sessions')) {
      return { ok: true, status: 200, json: async () => ({ enabled, sessions: enabled ? [] : [] }) }
    }
    if (String(url).includes('/bridge-status')) {
      return { ok: true, status: 200, json: async () => ({ bridge }) }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  return { asked, fetchMock }
}

export function lazyLocale() {
  const dictionaries = {}
  let active = 'zh'
  const listeners = new Set()
  return {
    dictionaries,
    setLocale: id => {
      active = id
      for (const fn of listeners) fn()
    },
    api: {
      register: (ns, dict) => { dictionaries[ns] = dict },
      bind: ns => key => dictionaries[ns]?.[active]?.[key] ?? key,
      getSnapshot: () => ({ active }),
      // The real service exposes `subscribe` and fires it on every snapshot change (a switch, and
      // late dictionary registration). A stub without it would have hidden the fix under test.
      subscribe: fn => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
  }
}

export const tick = () => new Promise(resolve => setTimeout(resolve, 5))

export function readinessFetch({ runtime, status = 200, calls = [] } = {}) {
  return async (url, init = {}) => {
    const path = String(url)
    calls.push({ url: path, method: init.method ?? 'GET' })
    if (path.includes('/runtime-status')) return { ok: status === 200, status, json: async () => ({ ok: true, runtime }) }
    if (path.includes('/runtime-provision')) return { ok: true, status: 200, json: async () => ({ ok: true, runtime }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: DEFAULT_SETTINGS, path: '/tmp/settings.json' }) }
  }
}

export function readinessComponent(exports) {
  const component = exports.__readinessSection
  assert.equal(typeof component, 'function', 'the readiness section is exported for this harness')
  return component
}

export function textOf(node, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) textOf(child, found)
    return found
  }
  if (node === null || node === undefined || typeof node === 'boolean') return found
  if (typeof node === 'string' || typeof node === 'number') {
    found.push(String(node))
    return found
  }
  if (typeof node === 'object') textOf(node.children, found)
  return found
}

export const failedRuntime = {
  channel: 'bundled',
  carrier: 'bundled',
  readiness: 'blocked',
  electron: { state: 'failed', detail: 'the download failed: fetch failed', at: '2026-11-03T15:00:00.000Z' },
  bridge: {
    present: false,
    state: 'absent',
    detail: 'no DSH Desktop install was found on this machine',
    running: false,
    runningDetail: 'no desktop shell has published a bridge endpoint',
  },
  canProvision: true,
}

export function bridgeRuntime(state, present = true) {
  return {
    ...failedRuntime,
    channel: 'sidebar',
    carrier: 'sidebar',
    bridge: { ...failedRuntime.bridge, present, state,
      mainExtension: { state: state === 'installed' ? 'loaded' : state === 'stale' ? 'pending-restart' : 'not-installed' } },
  }
}

export function bridgeButton(tree, label) {
  return elements(tree).find(node => node.type === 'button' && textOf(node).join('') === label)
}

export function maintenanceDocument(clicks = []) {
  return makeDocument({ querySelector(selector) {
    assert.equal(selector, '[data-windows-menu]')
    return { shadowRoot: { querySelector(inner) { assert.equal(inner, 'button'); return { click() { clicks.push('official-menu') } } } } }
  } })
}

export function maintenanceTimers() {
  const pending = new Map()
  let next = 0
  return {
    pending,
    setTimeout(fn, ms) { const id = ++next; pending.set(id, { fn, ms }); return id },
    clearTimeout(id) { pending.delete(id) },
    async run(ms = 1000) {
      const entry = [...pending].find(([, timer]) => timer.ms === ms)
      assert.ok(entry, `a ${ms}ms maintenance poll was scheduled`)
      pending.delete(entry[0]); entry[1].fn(); await tick()
    },
  }
}

export function maintenanceFixture({ state = 'missing', initialJob, post } = {}) {
  const calls = []
  let job = initialJob, runtime = bridgeRuntime(state), offline = false
  const fetchMock = async (url, init = {}) => {
    const path = String(url)
    calls.push({ path, init })
    if (path.endsWith('/bridge-action')) throw Error('legacy bridge-action must never be called')
    if (path.endsWith('/bridge-maintenance')) {
      if (init.method === 'POST') {
        if (post) return await post(init)
        const { action } = JSON.parse(init.body)
        job = { id: 'maintenance-1', phase: 'armed', action, at: '2026-11-06T02:00:00.000Z' }
        return { ok: true, status: 202, json: async () => ({ ok: true, accepted: true, protocol: 1, job }) }
      }
      if (offline) throw Error('connection interrupted while restarting')
      return { ok: true, status: 200, json: async () => ({ ok: true, protocol: 1, ...(job ? { job } : {}) }) }
    }
    if (path.endsWith('/runtime-status')) return { ok: true, status: 200, json: async () => ({ ok: true, runtime }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: DEFAULT_SETTINGS, enabled: false }) }
  }
  return {
    calls, fetchMock,
    setJob(next) { job = next },
    setRuntime(next) { runtime = next },
    setOffline(next) { offline = next },
  }
}
