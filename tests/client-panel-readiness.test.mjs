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

test('a disabled remote view mounts no entry and never asks about the bridge', async () => {
  const { asked, fetchMock } = watchHostFetch({ enabled: false })
  const document = documentWith()
  await mount({ fetch: fetchMock, document })
  await tick()

  const layers = elements(activeDocument.body.children ?? [])
    .filter(node => String(node.className) === 'dsh-bw-watch')
  assert.equal(layers.length, 0, 'no entry was appended: a feature nobody enabled shows nothing')
  assert.equal(asked.some(url => url.includes('/bridge-status')), false,
    'and no diagnostic request is made for it')
})

test('an enabled remote view mounts the entry and then asks about the bridge', async () => {
  const { asked, fetchMock } = watchHostFetch({
    enabled: true,
    bridge: { state: 'stale', present: true, command: 'node desktop-bridge/install.mjs "<root>" --restart' },
  })
  await mount({ fetch: fetchMock, document: documentWith() })
  await tick()

  const layers = elements(activeDocument.body.children ?? [])
    .filter(node => String(node.className) === 'dsh-bw-watch')
  assert.equal(layers.length, 1, 'exactly one entry, and only because watching is on')
  assert.equal(asked.some(url => url.includes('/bridge-status')), true,
    'the diagnostic belongs to the enabled feature')
})

test('the panel labels are translated, not left as keys', async () => {
  const locale = lazyLocale()
  const { fetchMock } = watchHostFetch({ enabled: true, bridge: { state: 'installed', present: true } })
  await mount({ fetch: fetchMock, document: documentWith(), locale: locale.api })
  await tick()

  const nodes = elements(activeDocument.body.children ?? [])
  const title = nodes.find(node => String(node.className) === 'dsh-bw-watch-title')
  const open = nodes.find(node => String(node.className) === 'dsh-bw-watch-label')
  assert.ok(title !== undefined, 'the panel title exists')
  assert.equal(title.textContent, locale.dictionaries['settings.dsh-builtin-browser'].zh['watch.title'],
    'the title is the translated string, not the key')
  assert.notEqual(title.textContent, 'watch.title', 'the reported symptom must not be back')
  assert.ok(open !== undefined && open.textContent !== 'watch.open', 'the entry label is translated too')
})

test('the panel paints with a token the shipped theme defines', () => {
  const source = clientBundle()
  // The *usage* must be gone; the name may still appear in the comment that explains why.
  assert.equal(source.includes('var(--dsw-alias-bg-elevated'), false,
    'that token does not exist in the theme this ships against, so its fallback was the only thing seen')
  assert.match(source, /var\(--dsw-alias-bg-layer-2/, 'the token the host uses for elevated surfaces')
})

test('the panel sits above its button instead of on top of it', () => {
  const source = clientBundle()
  const panel = /\.dsh-bw-watch-panel \{[^}]*\}/.exec(source)
  assert.ok(panel !== null, 'the panel rule exists')
  assert.match(panel[0], /bottom: calc\(100% \+ \d+px\)/,
    'positioned against the button box, so the 6px overlap cannot come back with a font change')
  assert.equal(/bottom: 40px/.test(panel[0]), false, 'the hard-coded 40px is gone')
})

test('the close control is visible, and the overlay stays under host dialogs', () => {
  const source = clientBundle()
  const close = /\.dsh-bw-watch-close \{[^}]*\}/.exec(source)
  assert.ok(close !== null)
  assert.match(close[0], /border: 1px solid/, 'it has an edge: a 16px glyph at 70% opacity was invisible')
  assert.match(close[0], /border-radius/, 'and reads as a control')
  assert.equal(/opacity: \.7/.test(close[0]), false, 'no longer faded into the title')

  const layer = /\.dsh-bw-watch \{[^}]*\}/.exec(source)
  assert.ok(layer !== null)
  const z = /z-index: (\d+)/.exec(layer[0])
  assert.ok(z !== null, 'the layer states its stacking')
  assert.ok(Number(z[1]) < 2147483000, 'and it is no longer above everything the host draws')
  assert.ok(Number(z[1]) >= 100, 'while still above ordinary page content')
})

test('the hidden attribute actually hides the preview image', () => {
  const source = clientBundle()
  assert.match(source, /\.dsh-bw-watch-img\[hidden\] \{ display: none; \}/,
    'an author display rule needs its own [hidden] rule to honour the attribute')
  // And the script still uses the attribute, which is what the rule makes effective.
  assert.match(source, /img\.hidden = true/)
})

test('the settings panel offers the remote-view switch, bound to the document', async () => {
  const { tree } = await mount({ settings: { ...DEFAULT_SETTINGS, remoteView: { enabled: false } } })
  const toggle = elements(tree).find(element => element.props?.labelKey === 'remoteView.enabled')?.props
  assert.ok(toggle !== undefined, 'the switch is rendered')
  assert.equal(toggle.checked, false, 'and shows what the document says')

  const on = await mount({ settings: { ...DEFAULT_SETTINGS, remoteView: { enabled: true } } })
  const checked = elements(on.tree).find(element => element.props?.labelKey === 'remoteView.enabled')?.props
  assert.equal(checked.checked, true, 'including when it is on')
})

test('flipping the remote-view switch writes exactly that field and re-evaluates the entry', async () => {
  // The re-evaluation is the whole point: a write that only stored the value left the user with a
  // switch that did nothing until a reload (issue #46).
  let enabled = false
  const asked = []
  // Serve the settings document as well as the two watch endpoints: the panel renders nothing until
  // its GET succeeds, and a mock that only knows the watch routes hides the switch under test.
  const documentSettings = () => ({ ...DEFAULT_SETTINGS, remoteView: { enabled } })
  const fetchMock = async (url, init) => {
    const path = String(url)
    if (path.includes('/browser-view/sessions')) {
      asked.push('sessions')
      return { ok: true, status: 200, json: async () => ({ enabled, sessions: [] }) }
    }
    if (path.includes('/bridge-status')) {
      asked.push('bridge-status')
      return { ok: true, status: 200, json: async () => ({ bridge: { state: 'installed', present: true } }) }
    }
    if (path.includes('/dsh-builtin-browser/settings')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(init.body)
        enabled = body.remoteView.enabled === true
        return { ok: true, status: 200, json: async () => ({ ok: true, settings: documentSettings() }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, settings: documentSettings(), path: '' }) }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }

  const { tree } = await mount({ fetch: fetchMock, document: documentWith(), settings: { ...DEFAULT_SETTINGS, remoteView: { enabled: false } } })
  await tick()
  const layerCount = () => elements(activeDocument.body.children ?? []).filter(node => String(node.className) === 'dsh-bw-watch').length
  assert.equal(layerCount(), 0, 'off: no entry')

  const toggle = elements(tree).find(element => element.props?.labelKey === 'remoteView.enabled')?.props
  assert.ok(toggle !== undefined)
  await toggle.onChange(true)
  await tick()
  await tick()

  const writes = asked.length
  assert.ok(writes > 0, 'the switch re-evaluated the entry instead of only storing the value')
  assert.equal(layerCount(), 1, 'and the entry is on screen without a reload')
})

test('switching language updates the labels that are already mounted', async () => {
  const locale = lazyLocale()
  const { fetchMock } = watchHostFetch({ enabled: true, bridge: { state: 'installed', present: true } })
  await mount({ fetch: fetchMock, document: documentWith(), locale: locale.api })
  await tick()

  const byClass = name => elements(activeDocument.body.children ?? []).find(node => String(node.className) === name)
  const ns = 'settings.dsh-builtin-browser'
  assert.equal(byClass('dsh-bw-watch-title').textContent, locale.dictionaries[ns].zh['watch.title'],
    'starts in the host language')

  locale.setLocale('en')
  assert.equal(byClass('dsh-bw-watch-title').textContent, locale.dictionaries[ns].en['watch.title'],
    'and follows the switch without a reload')
  assert.equal(byClass('dsh-bw-watch-label').textContent, locale.dictionaries[ns].en['watch.open'])
})

test('readiness shows the carrier, the runtime and the bridge, with the reason a runtime failed', async () => {
  const fetchMock = readinessFetch({ runtime: failedRuntime })
  const mounted = await mount({ fetch: fetchMock, render: false })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
  const text = textOf(tree).join(' | ')
  for (const expected of [
    'readiness.status.bundledFailed',
    'readiness.carrier.bundled',
    'readiness.electron.failed',
    'readiness.bridge.absent',
  ]) {
    assert.match(text, new RegExp(expected.replace(/\./g, '\\.')), `the section names "${expected}"`)
  }
  assert.match(text, /fetch failed/, 'and carries the reason the host reported')
})

test('the prepare button appears exactly where it can do something', async () => {
  const fetchMock = readinessFetch({ runtime: failedRuntime })
  const mounted = await mount({ fetch: fetchMock, render: false })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
  const buttons = elements(tree).filter(node => node.type === 'button')
  const labels = buttons.map(button => textOf(button).join(''))
  assert.ok(labels.includes('readiness.prepare'), 'a failed preparation offers the retry')
  assert.ok(labels.includes('readiness.recheck'), 'and a plain re-read')

})

test('while a download runs there is no second one on offer', async () => {
  // The shared attempt exists so two downloads never write into the same directory: the button must
  // be gone in this state, and the control that stays says what is happening instead of looking idle.
  //
  // Its own mount, deliberately: the bundle captures its hooks from the host it was loaded with, so
  // rendering one instance's component on another instance's host runs no effects at all — which
  // reads as "the section never loaded" rather than as a harness mix-up.
  const preparing = { ...failedRuntime, readiness: 'blocked', canProvision: false, electron: { ...failedRuntime.electron, state: 'preparing' } }
  const fetchMock = readinessFetch({ runtime: preparing })
  const mounted = await mount({ fetch: fetchMock, render: false })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
  const labels = elements(tree).filter(node => node.type === 'button').map(button => textOf(button).join(''))
  assert.equal(labels.includes('readiness.prepare'), false, 'no second download on offer')
  assert.ok(textOf(tree).includes('readiness.preparing'), 'and the panel says what is happening')
})

test('pressing prepare posts to the provisioning route', async () => {
  const calls = []
  const fetchMock = readinessFetch({ runtime: failedRuntime, calls })
  const mounted = await mount({ fetch: fetchMock, render: false })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
  const prepare = elements(tree).find(node => node.type === 'button' && textOf(node).join('') === 'readiness.prepare')
  assert.ok(prepare !== undefined, 'the button is there to press')
  await prepare.props.onClick()
  await tick()
  const posts = calls.filter(call => call.method === 'POST')
  assert.equal(posts.length, 1, 'exactly one request')
  assert.match(posts[0].url, /\/dsh-builtin-browser\/runtime-provision$/, 'to the route that starts the download')
})

test('a host without the route hides the section instead of reporting HTTP 404', async () => {
  // The skew every update produces: the client bundle is read at request time, the host's code is
  // whatever started with the process. Showing "could not read readiness: HTTP 404" would report the
  // user's missing restart as a fault in their settings.
  const fetchMock = readinessFetch({ runtime: failedRuntime, status: 404 })
  const mounted = await mount({ fetch: fetchMock, render: false })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
  assert.equal(tree, null, 'nothing is rendered at all')
  const text = textOf(tree).join(' ')
  assert.equal(/HTTP 404|readiness\.failed/.test(text), false, 'no error text either')
})

test('a language switch reaches the readiness labels that are already on screen', async () => {
  // `translate` is a module-level binding that `apply()` re-binds on every locale snapshot, but React
  // has no idea that happened: before `useLocaleVersion`, every label kept the language it was first
  // rendered in. The watch panel's version of this bug is covered above (its DOM is rewritten by
  // hand); this is the React section, which needs the subscription to re-render instead.
  const locale = lazyLocale()
  const fetchMock = readinessFetch({ runtime: failedRuntime })
  const mounted = await mount({ fetch: fetchMock, render: false, locale: locale.api })
  const zh = textOf(await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)).join(' | ')
  assert.match(zh, /内置 Electron/, 'starts in the host language')

  locale.setLocale('en')
  const en = textOf(await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)).join(' | ')
  assert.match(en, /Bundled Electron/, 'and follows the switch without a reload')
  assert.equal(/内置 Electron/.test(en), false, 'with no label left in the old language')
})

test('an installed bridge with no running shell names that state and retains external maintenance', async () => {
  // The gap between "installed" and "running" is the state users hit most (the desktop app is
  // closed). The row must not read a plain "Installed", and the sentence under it must explain the
  // process while retaining an external command for an explicit reinstall.
  const closedDesktop = {
    channel: 'sidebar',
    carrier: 'sidebar',
    readiness: 'blocked',
    electron: { state: 'present', detail: 'an Electron runtime is already available', at: '2026-11-03T15:00:00.000Z' },
    bridge: {
      present: true,
      state: 'installed',
      detail: 'the shell loads the patched tree and the bridge is in it',
      running: false,
      runningDetail: 'the shell that published the endpoint (pid 4242) is not running',
      command: 'node ".../desktop-bridge/install.mjs" "C:/DSH Desktop"',
    },
    canProvision: false,
  }
  const fetchMock = readinessFetch({ runtime: closedDesktop })
  const mounted = await mount({ fetch: fetchMock, render: false })
  const text = textOf(await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)).join(' | ')
  assert.match(text, /readiness\.bridge\.installedNotRunning/, 'the row names the real state')
  assert.match(text, /pid 4242/, 'and the sentence names the process that is missing')
  assert.match(text, /install\.mjs/, 'the command remains available for external maintenance')
})

test('an installed bridge that IS running says so, rather than a bare "installed"', async () => {
  const running = {
    channel: 'sidebar',
    carrier: 'sidebar',
    readiness: 'ready',
    electron: { state: 'present', detail: 'an Electron runtime is already available', at: '2026-11-03T15:00:00.000Z' },
    bridge: {
      present: true,
      state: 'installed',
      detail: 'the shell loads the patched tree and the bridge is in it',
      running: true,
      runningDetail: 'a desktop shell is running and answering on its published endpoint',
    },
    canProvision: false,
  }
  const fetchMock = readinessFetch({ runtime: running })
  const mounted = await mount({ fetch: fetchMock, render: false })
  const text = textOf(await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)).join(' | ')
  assert.match(text, /readiness\.bridge\.installedRunning/, 'the row distinguishes running from merely installed')
  assert.equal(/readiness\.bridge\.installedNotRunning/.test(text), false, 'and does not claim the opposite')
  assert.match(text, /readiness\.status\.bridgeReady/, 'with the overall verdict naming the available sidebar bridge')
})

for (const { name, runtime, expected } of [
  {
    name: 'detected Chrome', expected: '已找到 Chrome',
    runtime: { ...failedRuntime, channel: 'chrome', carrier: 'system', resolvedCarrier: 'system', readiness: 'ready', systemBrowser: { checked: true, present: true, kind: 'chrome', path: 'C:/Browsers/Chrome/chrome.exe' } },
  },
  {
    name: 'missing configured Edge', expected: '未找到 Edge',
    runtime: { ...failedRuntime, channel: 'edge', carrier: 'system', resolvedCarrier: 'system', systemBrowser: { checked: true, present: false } },
  },
  {
    name: 'automatic selection of installed Edge', expected: '已找到 Edge',
    runtime: { ...failedRuntime, channel: 'auto', carrier: 'auto', resolvedCarrier: 'system', readiness: 'ready', systemBrowser: { checked: true, present: true, kind: 'edge', path: 'C:/Browsers/Edge/msedge.exe' } },
  },
  {
    name: 'automatic selection of the live sidebar over an installed system browser', expected: '侧栏桥可用',
    runtime: { ...failedRuntime, channel: 'auto', carrier: 'auto', resolvedCarrier: 'sidebar', readiness: 'ready', bridge: { present: true, state: 'installed', running: true }, systemBrowser: { checked: true, present: true, kind: 'chrome' } },
  },
  {
    name: 'automatic fallback to an available bundled runtime', expected: '内置运行环境可用',
    runtime: { ...failedRuntime, channel: 'auto', carrier: 'auto', resolvedCarrier: 'bundled', readiness: 'ready', electron: { state: 'present' }, systemBrowser: { checked: true, present: false } },
  },
  {
    name: 'missing bundled runtime', expected: '内置运行环境待安装',
    runtime: { ...failedRuntime, resolvedCarrier: 'bundled', electron: { state: 'idle' } },
  },
  {
    name: 'runtime download in progress', expected: '正在下载内置运行环境',
    runtime: { ...failedRuntime, resolvedCarrier: 'bundled', electron: { state: 'preparing' }, canProvision: false },
  },
  {
    name: 'sidebar bridge waiting for installation', expected: '侧栏桥待安装',
    runtime: { ...failedRuntime, channel: 'sidebar', carrier: 'sidebar', resolvedCarrier: 'sidebar', bridge: { present: true, state: 'missing', running: false } },
  },
  {
    name: 'sidebar bridge waiting for repair', expected: '侧栏桥待修复',
    runtime: { ...failedRuntime, channel: 'sidebar', carrier: 'sidebar', resolvedCarrier: 'sidebar', bridge: { present: true, state: 'stale', running: true } },
  },
  {
    name: 'installed bridge with the Desktop closed', expected: '等待 DSH Desktop 启动',
    runtime: { ...failedRuntime, channel: 'sidebar', carrier: 'sidebar', resolvedCarrier: 'sidebar', bridge: { present: true, state: 'installed', running: false } },
  },
]) {
  test(`readiness names the environment result: ${name}`, async () => {
    const locale = lazyLocale()
    const fetchMock = readinessFetch({ runtime })
    const mounted = await mount({ fetch: fetchMock, render: false, locale: locale.api })
    const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
    const headline = elements(tree).find(node => node.props.key === 'head')
    assert.ok(textOf(headline).includes(expected), 'the main row names the actual discovered carrier and its missing prerequisite')
    assert.doesNotMatch(textOf(tree).join(' '), /实际启动才能确定|Only a real launch can tell|readiness\.state\.unknown/)
    if (runtime.systemBrowser?.path) {
      const diagnostic = elements(tree).find(node => node.type === 'details' && node.props.key === 'diagnostics')
      assert.ok(textOf(diagnostic).includes(runtime.systemBrowser.path), 'the detected executable is available in diagnostics')
    }
  })
}

for (const message of ['桥接版本过旧，请点击 卸载并重装', '浏览器桥接不可用，请点击 卸载并重装']) {
test(`an incompatible bridge displays its reinstall error outside collapsed diagnostics: ${message}`, async () => {
  const runtime = bridgeRuntime('stale')
  runtime.bridge.detail = message
  const fetchMock = readinessFetch({ runtime })
  const mounted = await mount({ fetch: fetchMock, render: false })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
  const alert = elements(tree).find(node => node.props.key === 'bridge-compatibility-error')
  assert.equal(alert.props.role, 'alert')
  assert.ok(textOf(alert).includes(runtime.bridge.detail))
  assert.ok(bridgeButton(tree, 'readiness.bridge.reinstall'))
})
}

test('bridge maintenance names its automatic restart and retains the diagnostic command', async () => {
  const locale = lazyLocale()
  const runtime = bridgeRuntime('installed')
  runtime.bridge.command = 'node "C:/Plugin/desktop-bridge/install.mjs" "C:/DSH Desktop"'
  const fetchMock = readinessFetch({ runtime })
  const mounted = await mount({ fetch: fetchMock, render: false, locale: locale.api })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
  const zh = textOf(tree).join(' | ')
  assert.match(zh, /点击后将正常退出并重启 DSH/, 'the explicit action names the desktop restart')
  assert.match(zh, /外部终端/, 'the supported maintenance surface is named')
  const diagnostics = elements(tree).find(node => node.type === 'details' && node.props.key === 'diagnostics')
  assert.ok(textOf(diagnostics).includes(runtime.bridge.command), 'installed users retain the external reinstall command')
  locale.setLocale('en')
  const en = textOf(await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)).join(' | ')
  assert.match(en, /DSH will exit normally and restart after you click/)
  assert.doesNotMatch(en, /maintenance script/)
})

for (const [state, label] of [
  ['missing', 'readiness.bridge.reinstall'],
  ['stale', 'readiness.bridge.reinstall'],
  ['installed', 'readiness.bridge.reinstall'],
]) {
  test(`bridge ${state} offers its action outside folded diagnostics`, async () => {
    const calls = []
    const fetchMock = readinessFetch({ runtime: bridgeRuntime(state), calls })
    const mounted = await mount({ fetch: fetchMock, render: false })
    const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
    const controls = elements(tree).find(node => node.props.key === 'bridge-controls')
    const diagnostics = elements(tree).find(node => node.type === 'details' && node.props.key === 'diagnostics')
    assert.ok(controls, 'bridge management remains visible without opening diagnostics')
    // Reinstall and the "remove the bridge only" exit (#126); the extension moved to 高级设置.
    assert.equal(elements(controls).filter(node => node.type === 'button').length, 2)
    assert.ok(elements(controls).find(node => node.type === 'button' && node.props.key === 'uninstall'), 'the bridge can be removed without reinstalling')
    assert.equal(elements(controls).find(node => node.type === 'button' && node.props.key === 'install-extension'), undefined, 'the extension control is not in the main panel')
    assert.ok(bridgeButton(controls, label), 'the action matches the actual bridge state')
    assert.equal(bridgeButton(diagnostics, label), undefined, 'the primary action is not buried in diagnostics')
    assert.equal(elements(controls).filter(node => node.type === 'button' && node.props.key === 'reinstall').length, 1)
    assert.equal(bridgeButton(diagnostics, 'readiness.bridge.uninstall'), undefined, 'restore is not buried in diagnostics')
    assert.ok(textOf(controls).includes('readiness.bridge.maintenanceHint'), 'the restart is stated beside the explicit action')
    assert.equal(calls.filter(call => call.method === 'POST').length, 0, 'viewing settings starts no installation')
  })
}

test('bridge management requires a detected desktop installation', async () => {
  for (const runtime of [bridgeRuntime('absent', false), bridgeRuntime('missing', false), bridgeRuntime('absent', true)]) {
    const fetchMock = readinessFetch({ runtime })
    const mounted = await mount({ fetch: fetchMock, render: false })
    const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
    assert.equal(elements(tree).some(node => node.props.key === 'bridge-controls'), false)
    assert.equal(bridgeButton(tree, 'readiness.bridge.uninstall'), undefined)
  }
})

test('compatibility health ignores unknown capabilities and deliberate password-fill policy gates while keeping their rows', async () => {
  const report = {
    decisions: [
      { feature: 'browser.passwordFill', status: 'unavailable', reasonCode: 'policy-gate-off', messageKey: 'compat.error.policyGate', evidence: [] },
      { feature: 'browser.execute', status: 'unavailable', reasonCode: 'execute-gate-off', messageKey: 'compat.error.executeDisabled', evidence: [] },
      { feature: 'panel.open', status: 'unknown', reasonCode: 'carrier-capability-unknown', messageKey: 'compat.status.unknown', evidence: [] },
      { feature: 'sidebar.nativeViews', status: 'unknown', reasonCode: 'native-child-unavailable', messageKey: 'compat.error.nativeChildUnavailable', evidence: [] },
    ],
  }
  const fetchMock = async url => {
    if (String(url).endsWith('/compat-report')) return { ok: true, status: 200, json: async () => ({ ok: true, report }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: DEFAULT_SETTINGS, path: '/tmp/settings.json' }) }
  }
  const mounted = await mount({ fetch: fetchMock, render: false })
  const summaries = []
  const tree = await renderPanel(() => mounted.exports.__compatibilityReport({ onSummary: summary => summaries.push(summary) }), mounted.host, fetchMock)
  assert.equal(summaries.at(-1)?.issues, 0, 'unknown and policy-gated rows do not count as health issues')
  const text = textOf(tree).join(' | ')
  for (const feature of ['browser.passwordFill', 'browser.execute', 'panel.open', 'sidebar.nativeViews']) {
    assert.match(text, new RegExp(feature.replaceAll('.', '\\.')), `${feature} remains visible in the detailed report`)
  }
})

test('compatibility health ignores structurally inapplicable native sidebar rows on web while keeping them visible', async () => {
  const report = {
    host: { kind: 'web' },
    decisions: ['sidebar.acquire', 'sidebar.nativeViews', 'sidebar.childTabs'].map(feature => ({
      feature,
      status: 'unavailable',
      reasonCode: 'native-sidebar-host-not-applicable',
      messageKey: 'compat.status.unavailable',
      evidence: [],
    })),
  }
  const fetchMock = async url => {
    if (String(url).endsWith('/compat-report')) return { ok: true, status: 200, json: async () => ({ ok: true, report }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: DEFAULT_SETTINGS, path: '/tmp/settings.json' }) }
  }
  const mounted = await mount({ fetch: fetchMock, render: false })
  const summaries = []
  const tree = await renderPanel(() => mounted.exports.__compatibilityReport({ onSummary: summary => summaries.push(summary) }), mounted.host, fetchMock)
  assert.equal(summaries.at(-1)?.issues, 0, 'inapplicable native sidebar rows do not count as web health issues')
  const text = textOf(tree).join(' | ')
  for (const feature of ['sidebar.acquire', 'sidebar.nativeViews', 'sidebar.childTabs']) {
    assert.match(text, new RegExp(feature.replaceAll('.', '\\.')), `${feature} remains visible in the detailed report`)
  }
})

test('compatibility health counts native sidebar failures on desktop hosts', async () => {
  const report = {
    host: { kind: 'official-supported' },
    decisions: [
      { feature: 'sidebar.acquire', status: 'unavailable', reasonCode: 'carrier-capability-unavailable', messageKey: 'compat.error.carrierCapability', evidence: [] },
      { feature: 'sidebar.nativeViews', status: 'unavailable', reasonCode: 'native-surface-unavailable', messageKey: 'compat.error.nativeSurfaceUnavailable', evidence: [] },
      { feature: 'sidebar.childTabs', status: 'unavailable', reasonCode: 'native-child-unavailable', messageKey: 'compat.error.nativeChildUnavailable', evidence: [] },
    ],
  }
  const fetchMock = async url => {
    if (String(url).endsWith('/compat-report')) return { ok: true, status: 200, json: async () => ({ ok: true, report }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: DEFAULT_SETTINGS, path: '/tmp/settings.json' }) }
  }
  const mounted = await mount({ fetch: fetchMock, render: false })
  const summaries = []
  await renderPanel(() => mounted.exports.__compatibilityReport({ onSummary: summary => summaries.push(summary) }), mounted.host, fetchMock)
  assert.equal(summaries.at(-1)?.issues, 3)
})

test('compatibility health still counts proven non-policy degradation and unavailability', async () => {
  const report = {
    decisions: [
      { feature: 'browser.download', status: 'degraded', reasonCode: 'carrier-capability-degraded', messageKey: 'compat.status.degraded', evidence: [] },
      { feature: 'panel.sidebar', status: 'unavailable', reasonCode: 'carrier-capability-unavailable', messageKey: 'compat.error.carrierCapability', evidence: [] },
    ],
  }
  const fetchMock = async url => {
    if (String(url).endsWith('/compat-report')) return { ok: true, status: 200, json: async () => ({ ok: true, report }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: DEFAULT_SETTINGS, path: '/tmp/settings.json' }) }
  }
  const mounted = await mount({ fetch: fetchMock, render: false })
  const summaries = []
  await renderPanel(() => mounted.exports.__compatibilityReport({ onSummary: summary => summaries.push(summary) }), mounted.host, fetchMock)
  assert.equal(summaries.at(-1)?.issues, 2)
})

test('the health extension installer requires a personal Chrome or Edge profile', async () => {
  for (const [name, runtimeChannel, systemProfile, expected] of [
    ['personal Chrome profile', 'chrome', 'user', true],
    ['connected Edge', 'edge', 'user', false],
    ['plugin-owned Chrome profile', 'chrome', 'plugin', false],
    ['DSH sidebar', 'sidebar', 'plugin', false],
  ]) {
    const runtime = {
      ...failedRuntime,
      channel: runtimeChannel,
      carrier: runtimeChannel,
      resolvedCarrier: runtimeChannel === 'edge' ? 'extension' : runtimeChannel,
      readiness: 'ready',
      electron: { state: 'ready' },
      bridge: { present: true, state: 'installed', running: true, code: 'DESKTOP_MAIN_EXTENSION_UNSUPPORTED' },
      canProvision: false,
      extension: { browser: runtimeChannel, profile: systemProfile, connectionId: 'c1', state: runtimeChannel === 'edge' ? 'connected' : 'not-connected' },
    }
    const fetchMock = readinessFetch({ runtime })
    const mounted = await mount({ fetch: fetchMock, render: false })
    const Readiness = readinessComponent(mounted.exports)
    const tones = []
    const tree = await renderPanel(() => Readiness({ channel: runtimeChannel, systemProfile, experimental: true, onTone: tone => tones.push(tone) }), mounted.host, fetchMock)
    if (runtimeChannel === 'edge') {
      assert.equal(tones.at(-1), 'ok')
      assert.doesNotMatch(textOf(tree).join(' '), /DESKTOP_MAIN_EXTENSION_UNSUPPORTED|加载解压缩|extension.loadHint/)
    }
    assert.equal(elements(tree).some(node => node.type === 'button' && node.props.key === 'install-extension'), expected, name)
  }
})

test('clean-install compatibility maintenance opens the official menu after acknowledgement', async () => {
  const clicks = []
  const calls = []
  const report = {
    decisions: [{ feature: 'sidebar.nativeViews', status: 'unavailable', reasonCode: 'desktop-bridge-missing', userAction: 'install-bridge' }],
  }
  const fetchMock = async (url, init = {}) => {
    const path = String(url)
    calls.push({ path, init })
    if (path.endsWith('/compat-report')) return { ok: true, status: 200, json: async () => ({ ok: true, report }) }
    if (path.endsWith('/bridge-maintenance')) {
      assert.deepEqual(clicks, [], 'the menu opens only after maintenance accepts the job')
      return { ok: true, status: 202, json: async () => ({ ok: true, accepted: true, protocol: 1, quit: 'menu',
        job: { id: 'reinstall-clean', phase: 'armed', action: 'reinstall' } }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: DEFAULT_SETTINGS, path: '/tmp/settings.json' }) }
  }
  const mounted = await mount({ fetch: fetchMock, render: false, document: maintenanceDocument(clicks), timers: maintenanceTimers() })
  activeSandbox.window.confirm = () => true
  const tree = await renderPanel(mounted.exports.__compatibilityReport, mounted.host, fetchMock)
  const install = elements(tree).find(node => node.type === 'button' && textOf(node).join('') === 'install-bridge')
  assert.ok(install, 'the compatibility action is visible')
  install.props.onClick()
  await tick()
  const post = calls.find(call => call.init.method === 'POST')
  assert.equal(post?.path, '/dsh-builtin-browser/bridge-maintenance')
  assert.deepEqual(JSON.parse(post.init.body), { action: 'reinstall' })
  assert.deepEqual(clicks, ['official-menu'], 'the clean-install path completes the same menu handoff as readiness maintenance')
})

test('production settings reads host status even when the bridge endpoint is missing', async () => {
  for (const state of ['loaded', 'failed', 'pending-restart', 'not-installed']) {
    const fixture = maintenanceFixture({ state: 'missing' })
    const runtime = bridgeRuntime('missing')
    runtime.bridge.command = 'node legacy-injector.mjs'
    fixture.setRuntime(runtime)
    const calls = []
    const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(), timers: maintenanceTimers() })
    activeSandbox.window.dshDesktop = { mainExtensions: { async status(name) {
      calls.push(name); return { state, version: '0.7.42', ...(state === 'failed' ? { code: 'EXTENSION_START_FAILED' } : {}) }
    } } }
    const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
    assert.deepEqual([...new Set(calls)], ['dsh-builtin-browser'])
    assert.match(textOf(tree).join(' '), new RegExp('readiness.bridge.extension.' + state))
    assert.match(textOf(tree).join(' '), /0\.7\.42/)
    assert.doesNotMatch(textOf(tree).join(' '), /legacy-injector/)
    if (state === 'failed') assert.match(textOf(tree).join(' '), /EXTENSION_START_FAILED/)
    const install = elements(tree).find(node => node.props.key === 'reinstall')
    await install.props.onClick()
    const post = fixture.calls.find(call => call.init.method === 'POST')
    assert.deepEqual(JSON.parse(post.init.body), { action: 'reinstall', locale: 'zh' })
  }
})

test('a slow main-extension status probe does not block the readiness section', async () => {
  // The shell's status call probes the live extension carrier, which can take tens of seconds on a
  // wedged relay. The route's cached report renders within the status-call deadline instead of
  // sitting behind a blocking "Checking…" spinner the whole time.
  const fixture = maintenanceFixture({ state: 'installed' })
  fixture.setRuntime(bridgeRuntime('installed'))
  const timers = maintenanceTimers()
  let resolveStatus
  const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(), timers })
  activeSandbox.window.dshDesktop = { mainExtensions: { status() { return new Promise(resolve => { resolveStatus = resolve }) } } }
  let tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
  assert.match(textOf(tree).join(' '), /readiness\.loading/, 'still waiting while the status call is in flight')
  await timers.run(1500)
  tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
  const text = textOf(tree).join(' ')
  assert.doesNotMatch(text, /readiness\.loading/, 'the report paints at the deadline without the probe')
  assert.match(text, /readiness\.bridge\.installed/, 'and carries the route report')
  resolveStatus({ state: 'loaded', version: '0.7.42' })
  await tick()
  tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
  assert.match(textOf(tree).join(' '), /0\.7\.42/, 'the late answer still refines the panel')
})

test('production unsupported settings reports the capability code and offers the same reinstall', async () => {
  const fixture = maintenanceFixture({ state: 'installed' }), runtime = bridgeRuntime('installed')
  delete runtime.bridge.mainExtension
  fixture.setRuntime(runtime)
  const locale = lazyLocale()
  const mounted = await mount({ fetch: fixture.fetchMock, render: false, locale: locale.api, document: maintenanceDocument(), timers: maintenanceTimers() })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
  assert.match(textOf(tree).join(' '), /DESKTOP_MAIN_EXTENSION_UNSUPPORTED/)
  const install = elements(tree).find(node => node.props.key === 'reinstall')
  assert.match(textOf(install).join(' '), /卸载并重装/)
  await install.props.onClick()
  const post = fixture.calls.find(call => call.init.method === 'POST')
  assert.deepEqual(JSON.parse(post.init.body), { action: 'reinstall', locale: 'zh' })
})

test('English reinstall requests preserve the selected progress locale', async () => {
  const fixture = maintenanceFixture({ state: 'installed' }), locale = lazyLocale()
  locale.setLocale('en')
  const mounted = await mount({ fetch: fixture.fetchMock, render: false, locale: locale.api, document: maintenanceDocument(), timers: maintenanceTimers() })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
  await elements(tree).find(node => node.props.key === 'reinstall').props.onClick()
  const post = fixture.calls.find(call => call.init.method === 'POST')
  assert.deepEqual(JSON.parse(post.init.body), { action: 'reinstall', locale: 'en' })
})

test('production settings exposes exactly one fixed reinstall control in every bridge state', async () => {
  for (const state of ['missing', 'stale', 'installed']) {
    const fixture = maintenanceFixture({ state })
    const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(), timers: maintenanceTimers() })
    const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
    const controls = elements(tree).find(node => node.props.key === 'bridge-controls')
    assert.equal(elements(controls).filter(node => node.type === 'button' && node.props.key === 'reinstall').length, 1)
    const button = elements(tree).find(node => node.props.key === 'reinstall')
    assert.ok(button)
    await button.props.onClick()
    const post = fixture.calls.find(call => call.init.method === 'POST')
    assert.deepEqual(JSON.parse(post.init.body), { action: 'reinstall', locale: 'zh' })
  }
})

test('a running DSH Tauri exposes automatic maintenance even when no Desktop bridge exists', async () => {
  const fixture = maintenanceFixture({ state: 'absent' })
  fixture.setRuntime({
    ...bridgeRuntime('absent', false),
    shell: { kind: 'tauri', patchable: true, reason: 'DSH Tauri', recommendedCarrier: 'sidebar', running: true, hostPatch: { status: 'applied' } },
  })
  const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(), timers: maintenanceTimers() })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
  const button = elements(tree).find(node => node.props.key === 'reinstall')
  assert.ok(button, 'the running host keeps its maintenance control without requiring a Desktop install')
  assert.equal(elements(tree).find(node => node.props.key === 'uninstall'), undefined, 'Tauri does not expose the unsupported uninstall-only action')
  await button.props.onClick()
  const post = fixture.calls.find(call => call.init.method === 'POST')
  assert.equal(post.path, '/dsh-builtin-browser/bridge-maintenance')
  assert.deepEqual(JSON.parse(post.init.body), { action: 'reinstall', locale: 'zh' })
})

for (const [action, state, label, success] of [
  ['reinstall', 'missing', 'readiness.bridge.reinstall', 'readiness.bridge.installedDone'],
  ['reinstall', 'installed', 'readiness.bridge.reinstall', 'readiness.bridge.installedDone'],
]) {
  test(`automatic bridge ${action} arms the new endpoint before opening the official menu and waits for completion`, async () => {
    const fixture = maintenanceFixture({ state }), clicks = [], timers = maintenanceTimers()
    const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(clicks), timers })
    const Component = readinessComponent(mounted.exports)
    const tree = await renderPanel(Component, mounted.host, fixture.fetchMock)
    await bridgeButton(tree, label).props.onClick()
    const armed = await renderPanel(Component, mounted.host, fixture.fetchMock)
    const posts = fixture.calls.filter(call => call.init.method === 'POST')
    assert.equal(posts.length, 1)
    assert.equal(posts[0].path, '/dsh-builtin-browser/bridge-maintenance')
    assert.deepEqual(JSON.parse(posts[0].init.body), { action, locale: 'zh' })
    assert.equal(new Headers(posts[0].init.headers).get('content-type'), 'application/json')
    assert.deepEqual(clicks, ['official-menu'], 'only the exact official menu button is opened after acknowledgement')
    assert.ok(textOf(armed).includes('readiness.bridge.phase.armed'))
    assert.ok(textOf(armed).includes('readiness.bridge.progressHint'), 'handoff explains the independent progress and automatic startup')
    assert.equal(elements(armed).some(node => node.props.key === 'bridge-result'), false, 'an armed job is never reported as completed')
    assert.ok(elements(armed).filter(node => node.type === 'button').every(node => node.props.disabled === true))
    fixture.setRuntime(bridgeRuntime('installed'))
    fixture.setJob({ id: 'maintenance-1', action, phase: 'completed', ok: true, restarted: true })
    await timers.run()
    const finished = await renderPanel(Component, mounted.host, fixture.fetchMock)
    assert.ok(elements(finished).some(node => node.props.key === 'bridge-result' && textOf(node).includes(success)))
    assert.ok(bridgeButton(finished, 'readiness.bridge.reinstall'))
    assert.equal(fixture.calls.filter(call => call.path.endsWith('/runtime-status')).length, 2, 'completion refreshes actual runtime state')
    assert.equal(timers.pending.size, 0, 'terminal jobs leave no background maintenance polling')
  })
}

test('an in-flight handoff ignores duplicate clicks and disables concurrent controls', async () => {
  let complete
  const response = new Promise(resolve => { complete = resolve })
  const fixture = maintenanceFixture({ state: 'installed', post: () => response }), clicks = [], timers = maintenanceTimers()
  const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(clicks), timers })
  const Component = readinessComponent(mounted.exports)
  const tree = await renderPanel(Component, mounted.host, fixture.fetchMock)
  const install = bridgeButton(tree, 'readiness.bridge.reinstall')
  const task = install.props.onClick()
  await install.props.onClick()
  const pending = await renderPanel(Component, mounted.host, fixture.fetchMock)
  assert.equal(fixture.calls.filter(call => call.init.method === 'POST').length, 1)
  assert.ok(elements(pending).filter(node => node.type === 'button').every(node => node.props.disabled === true))
  const pendingButton = elements(pending).find(node => node.props.key === 'reinstall')
  assert.deepEqual(textOf(pendingButton), ['readiness.bridge.reinstall'], 'the label stays fixed while preparing')
  assert.equal(pendingButton.props['aria-busy'], 'true')
  assert.equal(pendingButton.props.style.cursor, 'default')
  assert.ok(elements(pending).some(node => node.props.role === 'status' && textOf(node).includes('readiness.bridge.working')), 'preparation feedback is present before the acknowledgement')
  assert.deepEqual(clicks, [], 'the menu remains closed until the worker is armed')
  complete({ ok: true, status: 202, json: async () => ({ ok: true, accepted: true, protocol: 1, job: { id: 'one', phase: 'armed', action: 'reinstall' } }) })
  await task
  await install.props.onClick()
  assert.equal(fixture.calls.filter(call => call.init.method === 'POST').length, 1, 'a stale click handler cannot submit after acceptance either')
  assert.deepEqual(clicks, ['official-menu'])
})

for (const { name, snapshot, documentLanguage, switchLanguage, expected } of [
  { name: 'current English snapshot', snapshot: 'en', documentLanguage: 'zh-CN', expected: 'en' },
  { name: 'current Chinese snapshot', snapshot: 'zh', documentLanguage: 'en-GB', expected: 'zh' },
  { name: 'current Japanese snapshot', snapshot: 'ja', documentLanguage: 'zh-CN', expected: 'en' },
  { name: 'a language switch before the click', snapshot: 'zh', switchLanguage: 'en', documentLanguage: 'zh-CN', expected: 'en' },
  { name: 'legacy English document language', documentLanguage: 'en-GB', expected: 'en' },
  { name: 'legacy Chinese document language', documentLanguage: 'zh-CN', expected: 'zh' },
  { name: 'an unavailable language source', documentLanguage: '', expected: 'zh' },
]) {
  test(`maintenance passes locale from ${name}`, async () => {
    const fixture = maintenanceFixture(), locale = lazyLocale()
    const document = maintenanceDocument()
    document.documentElement.lang = documentLanguage
    if (snapshot !== undefined) locale.setLocale(snapshot)
    else delete locale.api.getSnapshot
    const mounted = await mount({ fetch: fixture.fetchMock, render: false, document, locale: locale.api, timers: maintenanceTimers() })
    const Component = readinessComponent(mounted.exports)
    const tree = await renderPanel(Component, mounted.host, fixture.fetchMock)
    if (switchLanguage) locale.setLocale(switchLanguage)
    await elements(tree).find(node => node.props.key === 'reinstall').props.onClick()
    const post = fixture.calls.find(call => call.init.method === 'POST')
    assert.deepEqual(JSON.parse(post.init.body), { action: 'reinstall', locale: expected })
  })
}

test('a Desktop preload object can arm maintenance without a custom menu', async () => {
  const fixture = maintenanceFixture(), timers = maintenanceTimers()
  const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: makeDocument(), timers })
  activeSandbox.dshDesktop = {}
  const Component = readinessComponent(mounted.exports)
  const tree = await renderPanel(Component, mounted.host, fixture.fetchMock)
  await bridgeButton(tree, 'readiness.bridge.reinstall').props.onClick()
  assert.equal(fixture.calls.filter(call => call.init.method === 'POST').length, 1)
})

for (const desktop of [undefined, null]) test(`a surface without a Desktop preload shows no bridge control at all (dshDesktop=${desktop})`, async () => {
  const fixture = maintenanceFixture(), timers = maintenanceTimers()
  const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: makeDocument(), timers })
  activeSandbox.dshDesktop = desktop
  if (activeSandbox.window !== undefined) activeSandbox.window.dshDesktop = desktop
  const Component = readinessComponent(mounted.exports)
  const tree = await renderPanel(Component, mounted.host, fixture.fetchMock)
  // The row does not exist on a non-Desktop surface: nothing to click, and the panel never offers
  // a maintenance action it could not run.
  assert.equal(bridgeButton(tree, 'readiness.bridge.reinstall'), undefined)
  assert.equal(fixture.calls.some(call => call.init.method === 'POST'), false)
})

for (const [name, response, reason] of [
  ['old host', { ok: false, status: 404, data: { ok: false } }, 'readiness.bridge.unsupported'],
  ['missing protocol acknowledgement', { ok: true, status: 200, data: { ok: true, accepted: true, job: { id: 'unsafe', phase: 'armed', action: 'reinstall' } } }, 'invalid bridge maintenance acknowledgement'],
  ['HTTP rejection', { ok: false, status: 409, data: { ok: false, error: 'bridge-maintenance-in-progress' } }, 'bridge-maintenance-in-progress'],
  ['installer refusal', { ok: true, status: 200, data: { ok: false, output: 'EBUSY: archive locked' } }, 'EBUSY: archive locked'],
  ['connection failure', null, 'connection interrupted'],
]) {
  test(`a ${name} never opens the native menu and permits retry`, async () => {
    const fixture = maintenanceFixture({ post: () => {
      if (!response) throw Error(reason)
      return { ...response, json: async () => response.data }
    } }), clicks = [], timers = maintenanceTimers()
    const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(clicks), timers })
    const Component = readinessComponent(mounted.exports)
    const tree = await renderPanel(Component, mounted.host, fixture.fetchMock)
    await bridgeButton(tree, 'readiness.bridge.reinstall').props.onClick()
    const failed = await renderPanel(Component, mounted.host, fixture.fetchMock)
    assert.deepEqual(clicks, [])
    assert.ok(textOf(failed).join(' ').includes(reason), 'the reason remains visible in the short notice or diagnostics')
    assert.equal(elements(failed).some(node => node.props.key === 'bridge-result'), false)
    assert.equal(bridgeButton(failed, 'readiness.bridge.reinstall').props.disabled, false)
    assert.equal(fixture.calls.some(call => call.path.endsWith('/bridge-action')), false)
  })
}

test('a remounted panel resumes an active job and keeps polling through the restart disconnect', async () => {
  const job = { id: 'resumed', action: 'reinstall', phase: 'installing' }
  const fixture = maintenanceFixture({ initialJob: job }), timers = maintenanceTimers(), clicks = []
  const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(clicks), timers })
  const Component = readinessComponent(mounted.exports)
  const tree = await renderPanel(Component, mounted.host, fixture.fetchMock)
  assert.ok(textOf(tree).includes('readiness.bridge.phase.installing'))
  fixture.setOffline(true)
  await timers.run()
  const disconnected = await renderPanel(Component, mounted.host, fixture.fetchMock)
  assert.ok(textOf(disconnected).includes('readiness.bridge.phase.installing'), 'a disconnect preserves progress')
  assert.equal(elements(disconnected).some(node => node.props.key === 'bridge-error'), false)
  fixture.setOffline(false)
  for (const phase of ['restarting', 'verifying', 'completed']) {
    fixture.setJob({ ...job, phase, ...(phase === 'completed' ? { ok: true, restarted: true } : {}) })
    await timers.run()
    const next = await renderPanel(Component, mounted.host, fixture.fetchMock)
    assert.ok(textOf(next).includes(phase === 'completed' ? 'readiness.bridge.installedDone' : 'readiness.bridge.phase.' + phase))
  }
  assert.deepEqual(clicks, [], 'resume never repeats the native-menu handoff')
  assert.equal(fixture.calls.some(call => call.init.method === 'POST'), false)
  assert.equal(timers.pending.size, 0)
})

test('a fresh panel recovers a completed job without rearming maintenance', async () => {
  const fixture = maintenanceFixture({ state: 'installed', initialJob: { id: 'completed-before-mount', action: 'reinstall', phase: 'completed', ok: true, restarted: true } })
  const timers = maintenanceTimers(), clicks = []
  const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(clicks), timers })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
  assert.ok(textOf(tree).includes('readiness.bridge.installedDone'))
  assert.equal(bridgeButton(tree, 'readiness.bridge.reinstall').props.disabled, false)
  const controls = elements(tree).find(node => node.props.key === 'bridge-controls')
  assert.equal(elements(controls).filter(node => node.type === 'button' && node.props.key === 'reinstall').length, 1)
  assert.equal(fixture.calls.some(call => call.init.method === 'POST'), false)
  assert.deepEqual(clicks, [])
  assert.equal(timers.pending.size, 0)
})

for (const phase of ['failed', 'cancelled']) {
  test(`a ${phase} job exposes details only in diagnostics and enables retry`, async () => {
    const detail = 'worker diagnostic '.repeat(150)
    const fixture = maintenanceFixture({ initialJob: { id: 'finished', action: 'reinstall', phase, error: detail, output: 'worker output' } }), timers = maintenanceTimers()
    const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(), timers })
    const Component = readinessComponent(mounted.exports)
    const tree = await renderPanel(Component, mounted.host, fixture.fetchMock)
    const alert = elements(tree).find(node => node.props.key === 'bridge-job-error')
    assert.deepEqual(textOf(alert), ['readiness.bridge.' + phase])
    const diagnostics = elements(tree).find(node => node.props.key === 'diagnostics')
    assert.ok(textOf(diagnostics).join(' ').includes(detail))
    assert.equal(bridgeButton(tree, 'readiness.bridge.reinstall').props.disabled, false)
    assert.equal(elements(tree).some(node => node.props.key === 'bridge-result'), false)
    assert.equal(timers.pending.size, 0)
  })
}

for (const { name, error, output, expected } of [
  { name: 'a wrapped copy of worker output', output: 'worker waited 88.8s for the Desktop to close', error: 'Error: worker waited 88.8s for the Desktop to close', expected: 'Error: worker waited 88.8s for the Desktop to close' },
  { name: 'distinct worker output and recovery failure', output: 'bridge files were restored', error: 'recovery could not restart the Desktop', expected: 'recovery could not restart the Desktop\nbridge files were restored' },
]) {
  test(`maintenance diagnostics retain ${name} without duplicate output`, async () => {
    const fixture = maintenanceFixture({ initialJob: { id: 'diagnostic', action: 'reinstall', phase: 'failed', error, output } })
    const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(), timers: maintenanceTimers() })
    const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
    const detail = elements(tree).find(node => node.props.key === 'bridge-job-detail')
    assert.deepEqual(textOf(detail), [expected])
    assert.equal(textOf(detail).join('').split(output).length - 1, 1, 'the complete worker output appears once')
  })
}

test('an idle settings panel reads maintenance once without polling or opening the menu', async () => {
  const fixture = maintenanceFixture(), timers = maintenanceTimers(), clicks = []
  const mounted = await mount({ fetch: fixture.fetchMock, render: false, document: maintenanceDocument(clicks), timers })
  await renderPanel(readinessComponent(mounted.exports), mounted.host, fixture.fetchMock)
  assert.equal(fixture.calls.filter(call => call.path.endsWith('/bridge-maintenance')).length, 1)
  assert.equal(timers.pending.size, 0)
  assert.deepEqual(clicks, [])
})

test('reference records stay folded and expose previews without crowding backup actions', async () => {
  const mounted = await mount({ locale: lazyLocale().api })
  // The list is no longer part of the settings tree: it is composed inside the
  // on-demand menu beside the conversation input, and reachable through the
  // module's test seam.
  assert.equal(elements(mounted.tree).some(node => node.props.key === 'references'), false)
  const Component = mounted.exports.__references
  mounted.host.resetComponent()
  const fetchMock = async () => ({ ok: true, json: async () => ({ references: [{
    referenceId: 'ref-preview', title: '来源网页', pageUrl: 'https://example.com/source',
    capturedAt: '2026-11-08T01:00:00Z', partCount: 3,
    parts: [{ type: 'text', preview: '一段选中的正文' }, { type: 'image', preview: '示意图' }, { type: 'table', preview: '3x4' }],
  }] }) })
  const tree = await renderPanel(Component, mounted.host, fetchMock)
  assert.equal(tree.type, 'details')
  assert.equal(tree.props.open, undefined)
  const copy = textOf(tree).join(' ')
  for (const expected of ['来源网页', '一段选中的正文', '图片', '表格', 'example.com']) assert.ok(copy.includes(expected), expected)
  const transfer = elements(tree).find(node => node.props.key === 'transfer')
  assert.equal(transfer.type, 'details')
  assert.equal(transfer.props.open, undefined)
  assert.equal(elements(transfer).filter(node => node.type === 'button').length, 4)
  // Inside the conversation menu each record also offers the real actions.
  assert.equal(elements(tree).some(node => node.props.key === 'add'), false,
    'the settings rendering never shows conversation actions')
})

test('no aggregate reference menu is registered beside the composer', async () => {
  const mounted = await mount({ locale: lazyLocale().api })
  // The old `引用记录` entry (a list + import/export popover) is gone: the
  // conversation input renders one card per reference, so a second entry that
  // showed the same records only duplicated it.
  const menu = mounted.registrations.find(item => item.spec.name === 'conversation.input.left')
  assert.equal(menu, undefined, 'no separate reference entry is registered')
})

test('the record list used from the menu exposes add and remove per reference', async () => {
  const mounted = await mount({ locale: lazyLocale().api })
  const Component = mounted.exports.__references
  mounted.host.resetComponent()
  const fetchMock = async () => ({ ok: true, json: async () => ({ references: [{
    referenceId: 'ref-actions', title: '来源网页', pageUrl: 'https://example.com/source',
    capturedAt: '2026-11-08T01:00:00Z', partCount: 1,
    parts: [{ type: 'text', preview: '一段正文' }],
  }] }) })
  // The list is rendered through the menu's own props: this is the same call the
  // popover makes, just without driving the popover's state.
  const WithActions = () => Component({ withActions: true, sessionId: 'sess-A' })
  const tree = await renderPanel(WithActions, mounted.host, fetchMock)
  assert.ok(elements(tree).some(node => node.props.key === 'add'), 'add-to-conversation exists')
  assert.ok(elements(tree).some(node => node.props.key === 'remove'), 'remove exists')
  const add = elements(tree).find(node => node.props.key === 'add')
  assert.equal(textOf(add).join(''), '引用到会话')
})

test('a failed reference load keeps the records section and a working retry', async () => {
  const mounted = await mount({ locale: lazyLocale().api })
  const Component = mounted.exports.__references
  mounted.host.resetComponent()
  let failed = true
  const fetchMock = async () => ({ ok: !failed, status: 503, json: async () => ({ references: [] }) })
  const tree = await renderPanel(Component, mounted.host, fetchMock)
  assert.equal(tree.type, 'details')
  assert.ok(elements(tree).some(node => node.props.role === 'alert'))
  const retry = elements(tree).find(node => node.props.key === 'refresh')
  assert.equal(retry.props.disabled, false)
  failed = false
  retry.props.onClick()
  const recovered = await renderPanel(Component, mounted.host, fetchMock)
  assert.equal(elements(recovered).some(node => node.props.role === 'alert'), false)
  assert.ok(textOf(recovered).join(' ').includes('暂无网页引用'))
})

test('a third-party desktop shell hides bridge install / repair and recommends the system browser first', async () => {
  const locale = lazyLocale()
  const runtime = bridgeRuntime('missing', true)
  runtime.shell = { kind: 'third-party-shell', patchable: false, reason: 'out/main/index.js instead of lib/main.js', recommendedCarrier: 'edge', version: '0.14.0' }
  const fetchMock = readinessFetch({ runtime })
  const mounted = await mount({ production: true, fetch: fetchMock, render: false, locale: locale.api })
  const tree = await renderPanel(readinessComponent(mounted.exports), mounted.host, fetchMock)
  assert.equal(elements(tree).some(node => node.props.key === 'bridge-controls'), false, 'no install or repair for a shell the bridge never patches')
  assert.equal(bridgeButton(tree, 'readiness.bridge.reinstall'), undefined)
  const guidance = elements(tree).find(node => node.props.key === 'third-party-shell')
  assert.ok(guidance)
  const [first, second] = textOf(guidance)
  assert.match(first, /本机 Edge/, 'the system browser usable right now comes first')
  assert.match(second, /官方 DeepSeek Harness Desktop 或 DSH Web/, 'the native sidebar follows')
  assert.match(textOf(tree).join(' | '), /第三方 Desktop 外壳/)
})

