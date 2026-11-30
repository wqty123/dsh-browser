// WP17: compiled compatibility decisions project onto the tool surface before registration.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { collectCompatibilityFacts } from '../lib/compat/collect-facts.js'
import { compileCapabilityInventory } from '../lib/compat/capability-inventory.js'
import { compilePolicySnapshot } from '../lib/compat/policy-snapshot.js'
import { compileCompatibilityDecisions } from '../lib/compat/decision-compiler.js'
import { settingsFactsFromRaw } from '../lib/compat/settings-facts.js'
import { projectBrowserTools, projectionNotes } from '../lib/compat/tool-projection.js'
import { BROWSER_TOOL_NAMES } from '../lib/compat/tool-capabilities.js'

const AT = '2026-01-01T00:00:00.000Z'
const bridgeScope = {
  dshDesktop: {
    protocolVersion: 1,
    browser: {
      acquire() {}, release() {}, onOpenRequested() {},
      nativeViews: { protocolVersion: 1, persistentSession: true, acquire() {}, release() {} },
      childTabs: { protocolVersion: 2, registerOwner() {}, onCreated() {}, onClosed() {}, adopt() {} },
    },
  },
}
const desktop = { shell: { kind: 'official-supported', root: '/tmp/host', version: '1.0.0', runtime: 'electron', patchable: true }, scope: bridgeScope, system: { chrome: { detected: true, cdp: true }, edge: { detected: false }, electron: { detected: false } }, webPanelPresent: false }
const webPanel = { shell: { kind: 'none', patchable: false }, web: true, scope: {}, system: { chrome: { detected: false }, edge: { detected: false }, electron: { detected: false } }, webPanelPresent: true }
const unprobed = { shell: { kind: 'none', patchable: false }, scope: {}, system: { chrome: { detected: true }, edge: { detected: false }, electron: { detected: false } }, webPanelPresent: false }

function decisions(host, raw = {}) {
  const settings = settingsFactsFromRaw(raw, AT)
  const facts = collectCompatibilityFacts({ at: AT, settings, ...host })
  const inventory = compileCapabilityInventory(facts)
  return compileCompatibilityDecisions(inventory, compilePolicySnapshot(settings, inventory.cacheKey, AT))
}
const project = (host, raw, conditionalVisibility = true) => projectBrowserTools(decisions(host, raw), { conditionalVisibility })
const GATES_OFF = { actions: { allowExecute: false, allowDownload: false, allowCredentialWrite: false }, credentials: { allowRead: false } }
const ESCAPE = ['dsh_browser_help', 'dsh_browser_doctor', 'dsh_browser_load_tools']

test('a capable desktop registers the whole catalog', () => {
  const projection = project(desktop)
  assert.equal(projection.tools.size, BROWSER_TOOL_NAMES.length)
  assert.deepEqual(projection.summary.hide, [])
  assert.deepEqual(projection.summary.refuse, [])
  assert.equal(projection.get('dsh_browser_screenshot').mode, 'register')
})

test('web panel hosts hide screenshot, interaction and automated reference capture', () => {
  const projection = project(webPanel)
  for (const tool of ['dsh_browser_screenshot', 'dsh_browser_click', 'dsh_browser_type', 'dsh_browser_fill', 'dsh_browser_upload', 'dsh_browser_reference_capture', 'dsh_browser_snapshot', 'dsh_browser_request_takeover']) {
    assert.equal(projection.get(tool).mode, 'hide', tool)
    assert.equal(projection.get(tool).errorCode !== undefined, true, tool)
  }
  for (const tool of ['dsh_browser_open', 'dsh_browser_back', 'dsh_browser_reference_list', ...ESCAPE]) assert.equal(projection.get(tool).mode, 'register', tool)
})

test('gate-off tools are refused, and hidden only where the registry can hide conditionally', () => {
  const projection = project(desktop, GATES_OFF)
  for (const [tool, reasonCode, errorCode] of [
    ['dsh_browser_execute', 'execute-gate-off', 'BROWSER_EXECUTE_DISABLED'],
    ['dsh_browser_do', 'execute-gate-off', 'BROWSER_EXECUTE_DISABLED'],
    ['dsh_browser_code', 'execute-gate-off', 'BROWSER_EXECUTE_DISABLED'],
    ['dsh_browser_download', 'download-gate-off', 'BROWSER_DOWNLOAD_DISABLED'],
    ['dsh_browser_auth', 'credential-read-gate-off', 'BROWSER_AUTH_DISABLED'],
  ]) {
    const entry = projection.get(tool)
    assert.deepEqual([entry.mode, entry.reasonCode, entry.errorCode, entry.hiddenWhileGateClosed], ['refuse', reasonCode, errorCode, true], tool)
  }
  assert.equal(project(desktop, GATES_OFF, false).get('dsh_browser_execute').hiddenWhileGateClosed, false)
  assert.equal(projection.get('dsh_browser_click').mode, 'register')
  for (const tool of ESCAPE) assert.equal(projection.get(tool).mode, 'register')
})

test('unknown is not available, and a missing decision is unknown', () => {
  const projection = project(unprobed)
  for (const tool of ['dsh_browser_snapshot', 'dsh_browser_click', 'dsh_browser_wait', 'dsh_browser_screenshot']) {
    assert.equal(projection.get(tool).status, 'unknown', tool)
    assert.equal(projection.get(tool).mode, 'hide', tool)
  }
  const empty = projectBrowserTools([], { conditionalVisibility: true })
  assert.equal(empty.get('dsh_browser_click').mode, 'hide')
  assert.equal(empty.get('dsh_browser_click').reasonCode, 'decision-missing')
  for (const tool of ESCAPE) assert.equal(empty.get(tool).mode, 'register')
  assert.equal(empty.get('dsh_browser_not_cataloged').mode, 'hide')
})

test('a fallback is reported but never taken', () => {
  const projection = project({ ...unprobed, webPanelPresent: true })
  const wait = projection.get('dsh_browser_wait')
  assert.equal(wait.mode, 'hide')
  assert.deepEqual(wait.fallback, { feature: 'panel.navigate', carrier: 'webPanel', automatic: false })
  assert.ok(projectionNotes(projection).some(line => line.startsWith('dsh_browser_wait: hide') && line.includes('manual fallback: panel.navigate on webPanel')))
})

test('degraded features register with a notice', () => {
  const urlOnly = { ...desktop, scope: { dshDesktop: { protocolVersion: 1, browser: { ...bridgeScope.dshDesktop.browser, childTabs: { protocolVersion: 1, request() {} } } } }, system: { chrome: { detected: false }, edge: { detected: false }, electron: { detected: false } } }
  const decision = decisions(urlOnly).find(row => row.feature === 'sidebar.childTabs')
  const projection = projectBrowserTools([{ ...decision, status: 'degraded', reasonCode: 'native-child-unavailable' }], { conditionalVisibility: true })
  assert.equal(projection.get('dsh_browser_list_tabs').mode, 'degrade')
})

// ── registration integration ────────────────────────────────────────────────────────────────
const home = mkdtempSync(join(tmpdir(), 'dsh-projection-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = home
after(() => { if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome; rmSync(home, { recursive: true, force: true }) })
const { apply } = await import('../lib/tool-browser/index.js')
const { SettingsStore } = await import('../lib/browser-electron/settings-store.js')
const settingsFile = new SettingsStore().path()
let stamp = Date.now()
// A distinct mtime per write: the store caches by mtime, and two writes can land in one tick.
const writeSettings = raw => { mkdirSync(dirname(settingsFile), { recursive: true }); writeFileSync(settingsFile, JSON.stringify(raw)); stamp += 1000; utimesSync(settingsFile, new Date(stamp), new Date(stamp)) }

function mount(config, registry = {}) {
  const tools = new Map()
  const options = new Map()
  const logs = []
  const disposers = []
  after(() => { for (const dispose of disposers) dispose?.() })
  apply({
    tools: { ...registry, register: (tool, opts) => { tools.set(tool.name, tool); if (opts) options.set(tool.name, opts) } },
    systemPrompt: { section() {} },
    effect: fn => { disposers.push(fn()) },
    logger: { info: line => logs.push(line), warn: line => logs.push(line) },
    get: name => name === 'browser' ? { open: async () => 'session-1', exists: () => true, close: async () => {}, execute: async () => ({ ok: true, value: '1' }) } : undefined,
  }, config)
  return { tools, options, logs }
}

test('without decisions the registration is unchanged', () => {
  const { tools, options } = mount({})
  assert.ok(tools.has('dsh_browser_screenshot') && tools.has('dsh_browser_execute'))
  assert.equal(options.has('dsh_browser_execute'), false)
})

test('a web panel projection never registers or catalogs automation tools', async () => {
  const { tools, logs } = mount({ surface: 'tools', compatibility: { decisions: decisions(webPanel) } })
  for (const tool of ['dsh_browser_screenshot', 'dsh_browser_click', 'dsh_browser_reference_capture']) assert.equal(tools.has(tool), false, tool)
  for (const tool of ['dsh_browser_help', 'dsh_browser_doctor', 'dsh_browser_open']) assert.ok(tools.has(tool), tool)
  assert.ok(logs.some(line => line.includes('dsh_browser_screenshot: hide')))
  const help = await tools.get('dsh_browser_help').execute({ topic: 'compatibility' }, {})
  assert.match(help.text, /dsh_browser_click: hide/)

  const core = mount({ compatibility: { decisions: decisions(webPanel) } }).tools
  const loaded = await core.get('dsh_browser_load_tools').execute({ groups: ['forms'] }, { agent: { id: 'a' } })
  assert.deepEqual(loaded.loaded, [])
  assert.ok(loaded.unavailable.some(line => line.startsWith('dsh_browser_hover')))
  assert.equal(core.has('dsh_browser_code'), false, 'the code tool needs CDP, which a web panel lacks')
})

test('gate-off tools hide while closed and refuse structurally, following the live setting', async () => {
  writeSettings(GATES_OFF)
  const { tools, options } = mount({ compatibility: { decisions: decisions(desktop, GATES_OFF) } })
  assert.ok(tools.has('dsh_browser_execute'))
  assert.equal(options.get('dsh_browser_execute').when(), false)
  assert.equal(options.get('dsh_browser_code').when(), false)
  await assert.rejects(tools.get('dsh_browser_execute').execute({ script: '1' }, { agent: { id: 'a' } }), error => error.code === 'BROWSER_EXECUTE_DISABLED' && /enable-execute/.test(error.message))
  await assert.rejects(tools.get('dsh_browser_code').execute({ code: '1' }, { agent: { id: 'a' } }), error => error.code === 'BROWSER_EXECUTE_DISABLED')
  writeSettings({})
  assert.equal(options.get('dsh_browser_execute').when(), true)
})

test('a root registry cannot hide conditionally, so gate-off tools stay visible and refuse', async () => {
  writeSettings(GATES_OFF)
  const registry = { setRoot() {} }
  const { tools, options } = mount({ compatibility: { decisions: decisions(desktop, GATES_OFF) } }, registry)
  assert.ok(tools.has('dsh_browser_execute'))
  assert.equal(options.has('dsh_browser_execute'), false)
  await assert.rejects(tools.get('dsh_browser_execute').execute({ script: '1' }, { agent: { id: 'a' } }), error => error.code === 'BROWSER_EXECUTE_DISABLED')
  writeSettings({})
})
