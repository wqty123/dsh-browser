import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildCompatReport, createCompatReportHandler, COMPAT_REPORT_ROUTE } from '../lib/browser-electron/compat-route.js'
import { collectCompatibilityFacts } from '../lib/compat/collect-facts.js'
import { compileCapabilityInventory } from '../lib/compat/capability-inventory.js'
import { compilePolicySnapshot } from '../lib/compat/policy-snapshot.js'
import { compileCompatibilityDecisions } from '../lib/compat/decision-compiler.js'
import { settingsFactsFromRaw } from '../lib/compat/settings-facts.js'
import { BROWSER_FEATURES } from '../lib/compat/feature-catalog.js'
import { COMPAT_SCHEMA } from '../lib/compat/contracts.js'
import { COMPAT_USER_ACTIONS, compatUserAction, summarizeCompatUserActions } from '../lib/compat/user-actions.js'
import { zh, en } from '../assets/browser-panel-locales.mjs'
import { loadSettingsPanel } from '../src/client/settings/panel.ts'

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

function facts(overrides = {}) {
  return collectCompatibilityFacts({
    at: AT,
    shell: { kind: 'official-supported', root: '/tmp/private-host-root', version: '1.0.0', runtime: 'electron', patchable: true, reason: 'Desktop at /tmp/private-host-root' },
    scope: bridgeScope,
    settings: settingsFactsFromRaw({}, AT),
    system: {
      chrome: { detected: true, cdp: true, detail: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
      edge: { detected: true, detail: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      electron: { detected: false, detail: 'runtime missing under /home/alice/.dsh/electron' },
    },
    webPanelPresent: false,
    ...overrides,
  })
}

function harness(options = {}) {
  let collected = 0
  const handler = createCompatReportHandler({
    collect: () => { collected += 1; if (options.fail) throw new Error('probe failed at /home/alice/secret'); return options.facts ?? facts() },
    pluginVersion: () => 'test',
  })
  const request = async (init = {}) => {
    const req = new EventEmitter()
    req.method = init.method ?? 'GET'
    req.url = init.url ?? COMPAT_REPORT_ROUTE
    req.headers = { host: '127.0.0.1:3456', origin: 'http://127.0.0.1:3456', ...init.headers }
    req.socket = { remoteAddress: init.remoteAddress ?? '127.0.0.1' }
    const res = { statusCode: 0, headers: {}, writeHead(code, headers = {}) { this.statusCode = code; this.headers = headers }, end(text) { this.text = text ?? ''; this.body = text ? JSON.parse(text) : undefined } }
    await handler(req, res)
    return res
  }
  return { request, collected: () => collected }
}

test('GET compiles the full redacted report through the compiler boundary', async () => {
  const h = harness()
  const res = await h.request()
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['cache-control'], 'no-store, private')
  const { report, actions } = res.body
  assert.equal(report.schema, COMPAT_SCHEMA)
  assert.equal(report.pluginVersion, 'test')
  assert.equal(report.decisions.length, BROWSER_FEATURES.length)
  const s = report.summary
  assert.equal(s.available + s.degraded + s.unavailable + s.unknown, BROWSER_FEATURES.length)
  // Same answer as compiling directly: the route adds no decisions of its own.
  const inventory = compileCapabilityInventory(facts())
  const direct = compileCompatibilityDecisions(inventory, compilePolicySnapshot(facts().settings, inventory.cacheKey, AT))
  assert.deepEqual(report.decisions.map(d => [d.feature, d.status, d.reasonCode, d.userAction]), direct.map(d => [d.feature, d.status, d.reasonCode, d.userAction]))
  assert.ok(actions.every(row => compatUserAction(row.id) !== undefined))
  assert.doesNotMatch(res.text, /private-host-root|Program Files|Microsoft Edge\.app|\/home\/alice/)
  assert.equal(report.host.root, undefined)
})

test('summary view returns counts and structured actions, never raw decisions or inventory', async () => {
  const settings = settingsFactsFromRaw({ actions: { allowExecute: false, allowDownload: false } }, AT)
  const res = await harness({ facts: facts({ settings }) }).request({ url: COMPAT_REPORT_ROUTE + '?view=summary' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.decisions, undefined)
  assert.equal(res.body.inventory, undefined)
  assert.equal(res.body.report, undefined)
  assert.equal(typeof res.body.summary.unavailable, 'number')
  const ids = res.body.actions.map(row => row.id)
  assert.deepEqual(ids.slice(0, 2), ['enable-execute', 'enable-download'])
  assert.deepEqual(res.body.actions[0].patch, { actions: { allowExecute: true } })
  assert.ok(res.body.actions[0].features.includes('browser.execute'))
})

test('GET is read-only: no settings file is created and non-GET methods never collect', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'compat-route-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const settingsPath = join(dir, 'settings.json')
  const view = buildCompatReport({ collect: () => facts({ settings: undefined, settingsPath }) })
  assert.equal(view.report.decisions.length, BROWSER_FEATURES.length)
  assert.equal(existsSync(settingsPath), false)
  assert.deepEqual(readdirSync(dir), [])
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const h = harness()
    const res = await h.request({ method })
    assert.equal(res.statusCode, 405)
    assert.equal(res.headers.allow, 'GET')
    assert.equal(h.collected(), 0)
  }
})

test('remote, forwarded, foreign-origin and cross-site requests are refused before collection', async () => {
  for (const init of [
    { remoteAddress: '192.168.1.8' },
    { headers: { 'x-forwarded-for': '127.0.0.1' } },
    { headers: { forwarded: 'for=127.0.0.1' } },
    { headers: { origin: 'https://untrusted.invalid' } },
    { headers: { origin: 'null' } },
    { headers: { 'sec-fetch-site': 'cross-site' } },
  ]) {
    const h = harness()
    assert.equal((await h.request(init)).statusCode, 403, JSON.stringify(init))
    assert.equal(h.collected(), 0)
  }
})

test('collector failures answer a generic error without leaking probe messages', async () => {
  const res = await harness({ fail: true }).request()
  assert.equal(res.statusCode, 500)
  assert.deepEqual(res.body, { ok: false, error: 'compat-report-failed' })
})

test('every decision userAction maps to a structured, localized action', () => {
  const ids = ['choose-chrome', 'choose-edge', 'install-bridge', 'enable-download', 'enable-execute', 'open-settings', 'retry', 'report-compatibility']
  assert.deepEqual(Object.keys(COMPAT_USER_ACTIONS).sort(), [...ids].sort())
  for (const id of ids) {
    const action = compatUserAction(id)
    assert.equal(action.id, id)
    assert.equal(typeof zh[action.labelKey], 'string', `zh ${action.labelKey}`)
    assert.equal(typeof en[action.labelKey], 'string', `en ${action.labelKey}`)
    assert.equal(action.kind === 'settings', action.patch !== undefined)
  }
  for (const key of ['compat.title', 'compat.summary', 'compat.openReport']) assert.ok(zh[key] && en[key], key)
  assert.equal(compatUserAction(undefined), undefined)
  assert.equal(compatUserAction('rm -rf'), undefined)
  assert.equal(compatUserAction('__proto__'), undefined)

  const matrix = [
    facts(),
    facts({ shell: { kind: 'none', patchable: false }, scope: {}, system: { chrome: { detected: true }, edge: { detected: false }, electron: { detected: false } } }),
    facts({ settings: settingsFactsFromRaw({ actions: { allowExecute: false, allowDownload: false, allowCredentialWrite: false }, credentials: { allowRead: false } }, AT) }),
  ]
  for (const sample of matrix) {
    const inventory = compileCapabilityInventory(sample)
    for (const decision of compileCompatibilityDecisions(inventory, compilePolicySnapshot(sample.settings, inventory.cacheKey, AT))) {
      if (decision.userAction !== undefined) assert.ok(compatUserAction(decision.userAction), decision.userAction)
    }
  }
  const grouped = summarizeCompatUserActions([
    { feature: 'a', userAction: 'report-compatibility' },
    { feature: 'b', userAction: 'enable-execute' },
    { feature: 'c', userAction: 'report-compatibility' },
    { feature: 'd', userAction: 'unknown-action' },
    { feature: 'e' },
  ])
  assert.deepEqual(grouped.map(row => [row.id, row.count, row.features]), [['enable-execute', 1, ['b']], ['report-compatibility', 2, ['a', 'c']]])
})

function panel(t, answer) {
  const states = []; const refs = []; let cursor = 0; let refCursor = 0; let mounted = false
  const effects = []; const cleanup = []; const urls = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: initial => { const i = cursor++; if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial; return [states[i], value => { states[i] = value }] },
    useRef: initial => refs[refCursor++] ?? (refs[refCursor - 1] = { current: initial }),
    useEffect: effect => { if (!mounted) effects.push(effect) },
    useCallback: fn => fn,
  }
  t.mock.method(globalThis, 'setInterval', () => 0)
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => { urls.push([url, init.method ?? 'GET']); return answer(url, init) })
  const exports = loadSettingsPanel(() => react)
  exports.apply({ effect: fn => { const end = fn(); if (typeof end === 'function') cleanup.push(end) },
    locale: { register() {}, bind: () => key => key }, slots: { inject: (_name, fn) => fn(), register() {} }, inject() {} })
  t.after(() => { for (const end of cleanup.reverse()) end() })
  const patches = []
  const render = () => { cursor = 0; refCursor = 0; return exports.__compatSummarySection({ busy: false, onPatch: next => patches.push(next) }) }
  const mount = async () => { render(); for (const fn of effects.splice(0)) { const end = fn(); if (typeof end === 'function') cleanup.push(end) }; mounted = true; await new Promise(setImmediate); return render() }
  return { urls, patches, mount, render }
}
const elements = node => node == null ? [] : Array.isArray(node) ? node.flatMap(elements) : typeof node === 'object' ? [node, ...elements(node.children)] : []

test('settings summary shows counts and structured remedies without dumping report JSON', async t => {
  const p = panel(t, () => ({ ok: true, status: 200, json: async () => ({ ok: true,
    summary: { available: 10, degraded: 1, unavailable: 2, unknown: 3 },
    actions: [
      { id: 'enable-execute', count: 1, patch: { actions: { allowExecute: true, injected: true } } },
      { id: 'install-bridge', count: 2 },
      { id: 'evil-action', count: 1, labelKey: 'x', patch: { browser: { channel: 'evil' } } },
      { id: 'report-compatibility', count: 4 },
    ],
    decisions: [{ feature: 'secret-raw-json' }] }) }))
  const tree = await p.mount()
  assert.deepEqual(p.urls, [[COMPAT_REPORT_ROUTE + '?view=summary', 'GET']])
  const nodes = elements(tree)
  const text = JSON.stringify(tree)
  assert.match(text, /compat\.title/)
  assert.match(text, /compat\.summary/)
  assert.doesNotMatch(text, /secret-raw-json|evil/)
  const buttons = nodes.filter(n => n.type === 'button')
  assert.deepEqual(buttons.map(n => n.props.key), ['enable-execute'])
  assert.ok(nodes.some(n => n.props?.key === 'guide-install-bridge'))
  const link = nodes.find(n => n.type === 'a')
  assert.equal(link.props.href, COMPAT_REPORT_ROUTE)
  buttons[0].props.onClick()
  // The patch is the client's own mapping, not the server's echo.
  assert.deepEqual(p.patches, [{ actions: { allowExecute: true } }])
})

test('settings summary stays out of the panel on a host without the route', async t => {
  const p = panel(t, () => ({ ok: false, status: 404, json: async () => ({}) }))
  assert.equal(await p.mount(), null)
})

test('embedded paths with spaces are redacted to the next delimiter', () => {
  const { report } = buildCompatReport({
    collect: () => facts({ shell: { kind: 'tauri', patchable: true, runtime: 'C:\\Users\\Alice Smith\\AppData\\Local\\dsh', reason: 'DSH Tauri at C:\\Users\\Alice Smith\\AppData\\Local\\dsh; sidebar host patch absent' } }),
  })
  const text = JSON.stringify(report)
  assert.doesNotMatch(text, /Alice|Smith|AppData/)
  assert.match(text, /sidebar host patch absent/)
})

test('browser switch remedies are withheld when that browser was not found', () => {
  const choices = sample => buildCompatReport({ collect: () => sample })
  const missing = choices(facts({ shell: { kind: 'none', patchable: false }, scope: {}, system: { chrome: { detected: false }, edge: { detected: false }, electron: { detected: false } } }))
  assert.ok(missing.report.decisions.some(d => d.userAction === 'choose-chrome'), 'fixture must produce a choose-chrome remedy')
  assert.ok(missing.actions.every(row => row.id !== 'choose-chrome' && row.id !== 'choose-edge'))
  const present = choices(facts({ shell: { kind: 'none', patchable: false }, scope: {}, system: { chrome: { detected: true }, edge: { detected: false }, electron: { detected: false } } }))
  assert.ok(present.actions.some(row => row.id === 'choose-chrome'))
})
