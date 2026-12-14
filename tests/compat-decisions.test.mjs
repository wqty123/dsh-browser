import assert from 'node:assert/strict'
import test from 'node:test'
import { collectCompatibilityFacts } from '../lib/compat/collect-facts.js'
import { compileCapabilityInventory } from '../lib/compat/capability-inventory.js'
import { compilePolicySnapshot } from '../lib/compat/policy-snapshot.js'
import { compileCompatibilityDecision, compileCompatibilityDecisions } from '../lib/compat/decision-compiler.js'
import { compileCompatReport } from '../lib/compat/report.js'
import { settingsFactsFromRaw } from '../lib/compat/settings-facts.js'
import { BROWSER_FEATURE_MAP, BROWSER_FEATURES } from '../lib/compat/feature-catalog.js'
import { COMPAT_SCHEMA, POLICY_SCHEMA } from '../lib/compat/contracts.js'

const bridgeScope = {
  dshDesktop: {
    protocolVersion: 1,
    browser: {
      acquire() {}, release() {}, onOpenRequested() {},
      nativeViews: { protocolVersion: 1, persistentSession: true, acquire() {}, attach() {}, command() {}, onState() {}, release() {} },
      childTabs: { protocolVersion: 2, registerOwner() {}, onCreated() {}, onClosed() {}, adopt() {} },
      sidebarCompanion: { protocolVersion: 1, methods: ['nativeSlot', 'openReservedTab'] },
    },
  },
}

function shell(kind, patchable = true) {
  return { kind, root: '/tmp/private-host-root', version: '1.0.0', runtime: 'electron', patchable }
}

function fixture(overrides = {}) {
  const facts = collectCompatibilityFacts({
    at: '2026-01-01T00:00:00.000Z',
    shell: shell('official-supported'),
    scope: bridgeScope,
    settings: settingsFactsFromRaw({}, '2026-01-01T00:00:00.000Z'),
    system: {
      chrome: { detected: true, cdp: true },
      edge: { detected: false },
      electron: { detected: true, cdp: false },
    },
    webPanelPresent: false,
    ...overrides,
  })
  const inventory = compileCapabilityInventory(facts)
  const policy = compilePolicySnapshot(facts.settings, inventory.cacheKey, '2026-01-01T00:00:01.000Z')
  return { facts, inventory, policy }
}

test('compileCapabilityInventory freezes facts into the v1 contract shape', () => {
  const { facts, inventory } = fixture()
  assert.equal(inventory.schema, COMPAT_SCHEMA)
  assert.equal(inventory.cacheKey, facts.cacheKey)
  assert.equal(inventory.generatedAt, facts.generatedAt)
  assert.equal(inventory.host.kind, 'official-supported')
  assert.equal(inventory.carriers.sidebar.cdp.status, 'available')
})

test('compilePolicySnapshot is stable, immutable-input oriented, and capability-hash sensitive', () => {
  const { inventory, policy } = fixture()
  assert.equal(policy.schema, POLICY_SCHEMA)
  assert.equal(policy.revision, compilePolicySnapshot(fixture().facts.settings, inventory.cacheKey, '2026-01-01T00:00:01.000Z').revision)
  assert.notEqual(policy.revision, compilePolicySnapshot(fixture().facts.settings, 'sha256:different', '2026-01-01T00:00:01.000Z').revision)
  assert.equal(policy.browser.channel, 'sidebar')
})

test('decision compiler keeps capabilities available when facts prove them', () => {
  const { inventory, policy } = fixture()
  const decision = compileCompatibilityDecision(BROWSER_FEATURE_MAP.get('browser.navigate'), inventory, policy)
  assert.equal(decision.status, 'available')
  assert.equal(decision.reasonCode, 'carrier-capability-available')
  assert.equal(decision.policyRevision, policy.revision)
})

test('execute gate closes browser.execute even when CDP is available', () => {
  const settings = settingsFactsFromRaw({ actions: { allowExecute: false } }, '2026-01-01T00:00:00.000Z')
  const { inventory } = fixture({ settings })
  const policy = compilePolicySnapshot(settings, inventory.cacheKey, '2026-01-01T00:00:01.000Z')
  const decision = compileCompatibilityDecision(BROWSER_FEATURE_MAP.get('browser.execute'), inventory, policy)
  assert.equal(decision.status, 'unavailable')
  assert.equal(decision.reasonCode, 'execute-gate-off')
  assert.equal(decision.userAction, 'enable-execute')
})

test('unknown facts stay unknown and expose explicit non-automatic fallback', () => {
  const { inventory, policy } = fixture({
    shell: { kind: 'none', patchable: false },
    scope: {},
    system: { chrome: { detected: true }, edge: { detected: false }, electron: { detected: false } },
  })
  const decision = compileCompatibilityDecision(BROWSER_FEATURE_MAP.get('browser.navigate'), inventory, policy)
  assert.equal(decision.status, 'unknown')
  assert.equal(decision.fallback, undefined)

  const withPanel = fixture({
    shell: { kind: 'none', patchable: false },
    scope: {},
    system: { chrome: { detected: true }, edge: { detected: false }, electron: { detected: false } },
    webPanelPresent: true,
  })
  const fallback = compileCompatibilityDecision(BROWSER_FEATURE_MAP.get('browser.navigate'), withPanel.inventory, withPanel.policy)
  assert.equal(fallback.status, 'unknown')
  assert.equal(fallback.fallback?.carrier, 'webPanel')
  assert.equal(fallback.fallback?.automatic, false)
})

test('manual panel unknowns keep the unknown reason instead of the terminal panel-unavailable code', () => {
  const { inventory, policy } = fixture({
    shell: { kind: 'none', patchable: false },
    scope: {},
    system: { chrome: { detected: true }, edge: { detected: false }, electron: { detected: false } },
    webPanelPresent: undefined,
  })
  const decision = compileCompatibilityDecision(BROWSER_FEATURE_MAP.get('panel.open'), inventory, policy)
  assert.equal(decision.status, 'unknown')
  assert.equal(decision.reasonCode, 'carrier-capability-unknown')
  assert.notEqual(decision.reasonCode, 'panel-unavailable')
})

test('manual panel features degrade explicitly when there is no panel host', () => {
  const { inventory, policy } = fixture({ host: undefined, shell: { kind: 'none', patchable: false }, webPanelPresent: false, scope: {} })
  const decision = compileCompatibilityDecision(BROWSER_FEATURE_MAP.get('panel.open'), inventory, policy)
  assert.equal(decision.status, 'unavailable')
  assert.equal(decision.reasonCode, 'panel-unavailable')
  assert.equal(decision.userAction, 'choose-chrome')
})

test('web hosts classify native sidebar capabilities as structurally not applicable', () => {
  const { inventory, policy } = fixture({
    shell: { kind: 'none', patchable: false },
    web: true,
    scope: {},
    webPanelPresent: true,
  })
  for (const feature of ['sidebar.acquire', 'sidebar.nativeViews', 'sidebar.childTabs']) {
    const decision = compileCompatibilityDecision(BROWSER_FEATURE_MAP.get(feature), inventory, policy)
    assert.equal(decision.status, 'unavailable', feature)
    assert.equal(decision.reasonCode, 'native-sidebar-host-not-applicable', feature)
    assert.equal(decision.userAction, undefined, feature)
    assert.ok(decision.evidence.some(row => row.detail.includes('has no native desktop sidebar surface')), feature)
  }
})

test('desktop hosts keep native sidebar protocol failures actionable', () => {
  const bridgeOnly = {
    dshDesktop: {
      protocolVersion: 1,
      browser: { acquire() {}, release() {}, onOpenRequested() {} },
    },
  }
  const { inventory, policy } = fixture({ scope: bridgeOnly })
  const decision = compileCompatibilityDecision(BROWSER_FEATURE_MAP.get('sidebar.nativeViews'), inventory, policy)
  assert.equal(decision.status, 'unavailable')
  assert.equal(decision.reasonCode, 'native-surface-unavailable')
  assert.equal(decision.userAction, 'install-bridge')
})

test('third-party shell patch maintenance fails closed without host-specific adaptation', () => {
  const { inventory, policy } = fixture({ shell: shell('third-party-shell', true) })
  const decision = compileCompatibilityDecision(BROWSER_FEATURE_MAP.get('maintenance.patch'), inventory, policy)
  assert.equal(decision.status, 'unavailable')
  assert.equal(decision.reasonCode, 'host-third-party-readonly')
})

test('compileCompatibilityDecisions covers the full catalog exactly once', () => {
  const { inventory, policy } = fixture()
  const decisions = compileCompatibilityDecisions(inventory, policy)
  assert.equal(decisions.length, BROWSER_FEATURES.length)
  assert.equal(new Set(decisions.map(decision => decision.feature)).size, BROWSER_FEATURES.length)
  assert.ok(decisions.every(decision => decision.schema === COMPAT_SCHEMA))
})

test('compat report is JSON-serializable and redacts private paths by default', () => {
  const { inventory, policy } = fixture()
  const decisions = compileCompatibilityDecisions(inventory, policy)
  const report = compileCompatReport({ inventory, policy, decisions, pluginVersion: 'test', generatedAt: '2026-01-01T00:00:02.000Z' })
  const serialized = JSON.stringify(report)
  assert.doesNotMatch(serialized, /private-host-root/)
  assert.equal(report.host.root, undefined)
  assert.equal(report.summary.available + report.summary.degraded + report.summary.unavailable + report.summary.unknown, decisions.length)
  assert.deepEqual(JSON.parse(serialized).policy.revision, policy.revision)
})

test('compat report redacts private paths embedded in diagnostic sentences', () => {
  const { inventory, policy } = fixture()
  const decisions = compileCompatibilityDecisions(inventory, policy)
  const withPath = decisions.map((decision, index) => index === 0
    ? { ...decision, evidence: [
        { source: 'test', confidence: 'verified', detail: 'executable detected at /home/alice/.local/share/dsh/host' },
        { source: 'test', confidence: 'verified', detail: '/mnt/alice/private-host' },
      ] }
    : decision)
  const report = compileCompatReport({ inventory, policy, decisions: withPath, generatedAt: '2026-01-01T00:00:02.000Z' })
  assert.equal(report.decisions[0].evidence[0].detail, 'executable detected at <path>')
  assert.equal(report.decisions[0].evidence[1].detail, '<path>')
  const windowsPath = decisions.map((decision, index) => index === 0
    ? { ...decision, evidence: [{ source: 'test', confidence: 'verified', detail: 'executable detected at C:\\Program Files\\DSH Browser\\host.exe' }] }
    : decision)
  const windowsReport = compileCompatReport({ inventory, policy, decisions: windowsPath, generatedAt: '2026-01-01T00:00:02.000Z' })
  assert.equal(windowsReport.decisions[0].evidence[0].detail, 'executable detected at <path>')
  assert.doesNotMatch(JSON.stringify(report), /alice|\/home\//u)
})
