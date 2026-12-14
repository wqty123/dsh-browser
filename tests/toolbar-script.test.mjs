import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

/**
 * Regression for the "dead toolbar" bug: the toolbar page's inline <script>
 * declared its preload-API binding at GLOBAL scope with the same name the
 * preload exposes it under:
 *
 *   contextBridge.exposeInMainWorld('bridge', {...})   // preload
 *   const bridge = window.bridge                       // toolbar <script>
 *
 * `exposeInMainWorld` installs a NON-CONFIGURABLE own property on the global
 * object. A global-scope `const`/`let`/`class` with that same name is an early
 * (parse-time) SyntaxError -- HasRestrictedGlobalProperty:
 *
 *   SyntaxError: Identifier 'bridge' has already been declared
 *
 * Because it is an early error the ENTIRE script is discarded: not a single
 * statement runs. Every handler the script wires up therefore never exists --
 * the address bar ignores Enter, back/forward/reload/new-tab are dead, the tab
 * strip stays empty forever, and no error is ever surfaced to the user (the
 * error strip is wired up by that same script). The page itself keeps working,
 * so `dsh_browser_*` tools look healthy while the visible window is unusable.
 *
 * NOTE ON DETECTION: this cannot be caught by parsing the script in `node:vm`.
 * vm does not model the restriction for `const` (it does for `let`), nor does
 * it reproduce it when the name is already bound via Object.defineProperty.
 * The enforcement below therefore checks the INVARIANT directly -- top-level
 * lexical bindings must not collide with the names the preload exposes -- which
 * is exactly the rule the runtime applies.
 */

const TOOLBAR_PAGE = fileURLToPath(new URL('../lib/browser-electron/toolbar-page.js', import.meta.url))
const HOST_WINDOWS = fileURLToPath(new URL('../lib/browser-electron/host-windows.js', import.meta.url))

const source = readFileSync(TOOLBAR_PAGE, 'utf8')
const hostSource = readFileSync(HOST_WINDOWS, 'utf8')

/**
 * Pull the body of the first template literal assigned to `name`.
 * The toolbar HTML/preload are embedded as ``const NAME = `...` ``, and their
 * contents contain no backticks or `${` interpolation, so a plain scan to the
 * next backtick is exact.
 */
function templateLiteralAfter(name) {
  const marker = `const ${name} = \``
  const start = source.indexOf(marker)
  assert.notEqual(start, -1, `${name} not found in host-main.js`)
  const bodyStart = start + marker.length
  const end = source.indexOf('`', bodyStart)
  assert.notEqual(end, -1, `unterminated ${name} template literal`)
  return source.slice(bodyStart, end)
}

/** The <script> body of the toolbar page (the last one; there is only one). */
function toolbarScript(html) {
  const open = html.lastIndexOf('<script>')
  assert.notEqual(open, -1, 'toolbar html has no <script>')
  const close = html.indexOf('</script>', open)
  assert.notEqual(close, -1, 'toolbar <script> is never closed')
  return html.slice(open + '<script>'.length, close)
}

/** Names the preload hands to contextBridge.exposeInMainWorld('name', ...). */
function exposedGlobalNames(preload) {
  const names = []
  const re = /exposeInMainWorld\(\s*(['"])(.*?)\1/g
  let m
  while ((m = re.exec(preload)) !== null) names.push(m[2])
  return names
}

/**
 * Top-level (column 0) lexical declarations in a classic script. Indented
 * declarations live inside functions/blocks and cannot hit the restriction, so
 * only unindented ones are collected.
 */
function topLevelLexicalDeclarations(script) {
  const names = []
  const re = /^(?:const|let|class)\s+([A-Za-z_$][\w$]*)/gm
  let m
  while ((m = re.exec(script)) !== null) names.push(m[1])
  return names
}

const preload = templateLiteralAfter('TOOLBAR_PRELOAD')
const html = templateLiteralAfter('TOOLBAR_HTML')
const script = toolbarScript(html)

test('the toolbar script has no global binding that shadows a contextBridge global', () => {
  const exposed = exposedGlobalNames(preload)
  // Guard the guard: if the preload stops using contextBridge the test below
  // would pass vacuously and silently stop protecting anything.
  assert.ok(exposed.length > 0, 'no exposeInMainWorld() found in the toolbar preload')

  const declared = topLevelLexicalDeclarations(script)
  const collisions = declared.filter((n) => exposed.includes(n))

  assert.deepEqual(
    collisions,
    [],
    `toolbar script declares global ${collisions.join(', ')} which the preload already exposes via ` +
      'contextBridge (non-configurable global). That is a parse-time SyntaxError which discards the ' +
      'whole script, leaving the toolbar inert. Rename the local binding (e.g. `tb`).',
  )
})

test('the toolbar script parses as a classic script', () => {
  // Catches unrelated syntax breakage in the embedded template (an unbalanced
  // brace, a backtick that terminated the TS template literal early, ...).
  assert.doesNotThrow(() => new vm.Script(script))
})

test('floating cards use a bounded native surface without expanding the toolbar or moving the page', () => {
  const start = hostSource.indexOf('export function layoutWindow(')
  const end = hostSource.indexOf('\n}', start) + 2
  const source = hostSource.slice(start, end).replace(/^export /, '')
  const context = vm.createContext({ TOOLBAR_HEIGHT: 64, sendToolbar() {} })
  vm.runInContext(source, context)
  let toolbarBounds
  let pageBounds
  let overlayBounds
  let overlayVisible
  const win = {
    window: { getContentSize: () => [900, 700] },
    toolbarView: { setBounds: bounds => { toolbarBounds = bounds } },
    overlayView: { setBounds: bounds => { overlayBounds = bounds }, setVisible: value => { overlayVisible = value } },
    views: new Map([['v1', { webContentsView: { setBounds: bounds => { pageBounds = bounds } } }]]),
    overlaySize: { width: 356, height: 52 },
  }
  context.layoutWindow(win)
  assert.equal(toolbarBounds.height, 64, 'header never expands over the website')
  assert.equal(overlayBounds.x, 544, 'page left of Find remains outside the native overlay hit region')
  assert.equal(overlayBounds.y, 64)
  assert.equal(overlayBounds.width, 356)
  assert.equal(overlayBounds.height, 52)
  assert.equal(overlayVisible, true)
  assert.equal(pageBounds.y, 64, 'overlay changes never shift the website')
  assert.equal(pageBounds.height, 636)
  win.overlaySize = { width: 1200, height: 900 }
  context.layoutWindow(win)
  assert.equal(overlayBounds.height, 636, 'overlay cannot exceed the page viewport')
  assert.equal(overlayBounds.width, 900)
  win.overlaySize = { width: 0, height: 0 }
  context.layoutWindow(win)
  assert.equal(overlayVisible, false, 'closing the stack releases page input area')
})

test('switching tabs keeps the floating toolbar above the selected page', () => {
  const start = hostSource.indexOf('function revealViewInWindow(')
  const end = hostSource.indexOf('export function showViewInWindow(', start)
  const context = vm.createContext({ refreshFindInWindow() {}, syncToolbar() {}, updateWindowTitle() {} })
  vm.runInContext(hostSource.slice(start, end) + '; globalThis.reveal = revealViewInWindow;', context)
  const stack = []
  const page = { setVisible() {}, webContents: {} }
  const toolbar = {}
  const overlay = {}
  const win = {
    views: new Map([['next', { webContentsView: page }]]),
    toolbarView: toolbar,
    overlayView: overlay,
    visibleViewId: undefined,
    findState: { open: true },
    window: { contentView: { removeChildView() {}, addChildView(view) { stack.push(view) } } },
  }
  context.reveal(win, 'next')
  assert.deepEqual(stack, [page, toolbar, overlay], 'both UI surfaces are raised even without a resize')
})

test('direct window close releases header, overlay and page renderers', () => {
  const start = hostSource.indexOf("w.on('closed', () => {")
  const end = hostSource.indexOf('const win =', start)
  let closed
  const released = []
  const view = name => ({ webContents: { close() { released.push(name) } } })
  const win = { toolbarView: view('header'), overlayView: view('overlay'), views: new Map([['page', { webContentsView: view('page') }]]) }
  const windows = new Map([['test', win]])
  const context = vm.createContext({ w: { on(_name, callback) { closed = callback } }, windows, key: 'test', onViewsDestroyed: undefined, rpcSocket: undefined })
  vm.runInContext(hostSource.slice(start, end), context)
  closed()
  assert.deepEqual(released.sort(), ['header', 'overlay', 'page'])
  assert.equal(windows.size, 0)
  assert.equal(win.views.size, 0)
})

test('the toolbar script wires up the controls the user interacts with', () => {
  assert.match(hostSource, /send\('commit-address', url\)/, 'overlay navigation commits the URL into the header renderer')
  assert.match(preload, /el.value = url; el.blur\(\)/, 'header releases the old focused query after a suggestion click')
  // Behavioural guard: the bug's symptom was that NONE of these ran. Assert the
  // script still references each wiring point, so a future refactor cannot
  // quietly drop them.
  for (const needle of [
    "addEventListener('keydown'",
    "getElementById('back').onclick",
    "getElementById('fwd').onclick",
    "getElementById('reload').onclick",
    "getElementById('newtab').onclick",
    '.onTabs(',
    '.onError(',
  ]) {
    assert.ok(script.includes(needle), `toolbar script no longer wires up: ${needle}`)
  }
})

test('every action the toolbar posts is one the host handles', () => {
  // The toolbar is fire-and-forget: an action the host does not recognise only
  // produces a stderr line, so a typo here is invisible to the user.
  const handled = new Set()
  const re = /case\s+'([^']+)'/g
  const handleToolbarAction = hostSource.slice(hostSource.indexOf('function handleToolbarAction'))
  let m
  while ((m = re.exec(handleToolbarAction)) !== null) handled.add(m[1])

  const posted = new Set()
  const rePost = /\bpost\(\s*'([^']+)'/g
  while ((m = rePost.exec(script)) !== null) posted.add(m[1])

  assert.ok(posted.size > 0, 'toolbar posts no actions')
  for (const action of posted) {
    assert.ok(handled.has(action), `toolbar posts '${action}' but the host has no case for it`)
  }
})
