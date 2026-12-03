/**
 * Deterministic compatibility contract fixtures. Every input a real collector would probe (desktop
 * shell, protocol scope, settings, system browsers, platform, clock) is supplied explicitly, so a
 * CompatReport built here never depends on the machine running the suite.
 */
import { collectCompatibilityFacts } from '../../../lib/compat/collect-facts.js'
import { compileCapabilityInventory } from '../../../lib/compat/capability-inventory.js'
import { compilePolicySnapshot } from '../../../lib/compat/policy-snapshot.js'
import { compileCompatibilityDecisions } from '../../../lib/compat/decision-compiler.js'
import { compileCompatReport } from '../../../lib/compat/report.js'
import { settingsFactsFromRaw } from '../../../lib/compat/settings-facts.js'

export const FACTS_AT = '2026-01-01T00:00:00.000Z'
export const POLICY_AT = '2026-01-01T00:00:01.000Z'
export const REPORT_AT = '2026-01-01T00:00:02.000Z'
export const PLUGIN_VERSION = '0.0.0-fixture'
export const PRIVATE_ROOT = '/opt/private-host-root'

const fn = () => {}

/** Protocol scopes: what `globalThis` would expose inside a desktop renderer. */
export const SCOPES = Object.freeze({
  full: () => ({
    dshDesktop: {
      protocolVersion: 1,
      browser: {
        acquire: fn, release: fn, onOpenRequested: fn,
        nativeViews: { protocolVersion: 1, persistentSession: true, acquire: fn, attach: fn, command: fn, onState: fn, release: fn },
        childTabs: { protocolVersion: 2, registerOwner: fn, onCreated: fn, onClosed: fn, adopt: fn },
        sidebarCompanion: { protocolVersion: 1, methods: ['nativeSlot', 'openReservedTab'] },
      },
    },
  }),
  urlOnlyChildTabs: () => ({
    dshDesktop: {
      protocolVersion: 1,
      browser: {
        acquire: fn, release: fn, onOpenRequested: fn,
        nativeViews: { protocolVersion: 1, acquire: fn, attach: fn, command: fn, onState: fn, release: fn },
        childTabs: { protocolVersion: 1, onRequested: fn },
        sidebarCompanion: { protocolVersion: 1, methods: ['nativeSlot'] },
      },
    },
  }),
  noChildTabs: () => ({
    dshDesktop: {
      protocolVersion: 1,
      browser: {
        acquire: fn, release: fn, onOpenRequested: fn,
        nativeViews: { protocolVersion: 1, acquire: fn, attach: fn, command: fn, onState: fn, release: fn },
        sidebarCompanion: { protocolVersion: 1, methods: ['nativeSlot'] },
      },
    },
  }),
  legacyBridge: () => ({ dshDesktop: { protocolVersion: 1, browser: { acquire: fn, release: fn, onOpenRequested: fn } } }),
  absent: () => ({}),
})

/** System browser discovery results. `{}` is "not probed", never a real probe. */
export const SYSTEMS = Object.freeze({
  standard: () => ({
    chrome: { detected: true, cdp: true, detail: 'chrome live CDP verified' },
    edge: { detected: false, detail: 'edge executable not detected' },
    electron: { detected: true, cdp: false, detail: 'electron runtime present; CDP not probed' },
  }),
  none: () => ({
    chrome: { detected: false, detail: 'chrome executable not detected' },
    edge: { detected: false, detail: 'edge executable not detected' },
    electron: { detected: false, detail: 'electron runtime not present' },
  }),
  unprobed: () => ({ chrome: {}, edge: {}, electron: {} }),
})

function shell(kind, extra = {}) {
  return {
    kind,
    patchable: false,
    reason: `${kind} fixture shell`,
    recommendedCarrier: kind === 'none' ? 'chrome' : 'sidebar',
    ...kind === 'none' ? {} : { root: PRIVATE_ROOT, version: '1.0.0', runtime: 'electron' },
    ...extra,
  }
}

const SHELLS = Object.freeze({
  'official-supported': () => shell('official-supported', { patchable: true }),
  'official-unpatchable': () => shell('official-supported', { patchable: false, reason: 'official-supported fixture shell; patch target read-only' }),
  tauri: () => shell('tauri', { patchable: true, runtime: `${PRIVATE_ROOT}/electron-rs`, running: true }),
  'third-party-shell': () => shell('third-party-shell', { patchable: true }),
  none: () => shell('none', { reason: 'no desktop shell fixture' }),
})

/** Settings documents for the gate matrix; `{}` is first-run defaults. */
export const SETTINGS = Object.freeze({
  defaults: {},
  'execute-off': { actions: { allowExecute: false } },
  'password-fill-confirm': { actions: { allowExecute: false }, credentials: { agentPasswordFill: 'confirm' } },
  'download-off': { actions: { allowDownload: false } },
  'credential-read-off': { credentials: { allowRead: false } },
  'credential-write-off': { actions: { allowCredentialWrite: false } },
  'all-off': { actions: { allowExecute: false, allowDownload: false, allowCredentialWrite: false }, credentials: { allowRead: false } },
  'actions-unreadable': { actions: 'not-an-object' },
})

const fixture = (name, description, input) => Object.freeze({ name, description, ...input })

/** The contract matrix. Names are snapshot file names under tests/fixtures/compat/. */
export const COMPAT_FIXTURES = Object.freeze([
  fixture('official-supported.full', 'official host, bridge + nativeViews + native-opener childTabs', { shell: 'official-supported', scope: 'full' }),
  fixture('official-supported.url-only-child-tabs', 'official host, childTabs protocol 1 (url-only)', { shell: 'official-supported', scope: 'urlOnlyChildTabs' }),
  fixture('official-supported.no-child-tabs', 'official host, nativeViews without childTabs', { shell: 'official-supported', scope: 'noChildTabs' }),
  fixture('official-supported.legacy-bridge', 'official host, protocol 1 bridge without nativeViews', { shell: 'official-supported', scope: 'legacyBridge' }),
  fixture('official-supported.bridge-absent', 'official host, no bridge visible in scope', { shell: 'official-supported', scope: 'absent' }),
  fixture('official-supported.unpatchable', 'official host with full protocols but a read-only patch target', { shell: 'official-unpatchable', scope: 'full' }),
  fixture('tauri.full', 'DSH Tauri host, full protocols', { shell: 'tauri', scope: 'full' }),
  fixture('tauri.bridge-absent', 'DSH Tauri host, no bridge visible in scope', { shell: 'tauri', scope: 'absent' }),
  fixture('third-party-shell.bridge-present', 'community shell exposing the full protocol surface', { shell: 'third-party-shell', scope: 'full' }),
  fixture('third-party-shell.bridge-absent', 'community shell without a bridge', { shell: 'third-party-shell', scope: 'absent' }),
  fixture('web.panel', 'web client with in-client panel and standard system browsers', { shell: 'none', scope: 'absent', web: true }),
  fixture('web.no-system-browser', 'web client with panel only', { shell: 'none', scope: 'absent', web: true, system: 'none' }),
  fixture('no-host.standard', 'no desktop shell, standard system browsers', { shell: 'none', scope: 'absent', webPanelPresent: false }),
  fixture('no-host.unprobed', 'no desktop shell, nothing probed', { shell: 'none', scope: 'absent', system: 'unprobed' }),
  ...Object.keys(SETTINGS).filter(name => name !== 'defaults').map(settings =>
    fixture(`gates.${settings}`, `official host, full protocols, settings ${settings}`, { shell: 'official-supported', scope: 'full', settings })),
])

/**
 * Build the CompatReport for one fixture. Only explicit inputs are used: `detectShell` throws so
 * an accidental real shell probe fails loudly instead of leaking machine facts into a snapshot.
 */
export function buildCompatFixture(entry) {
  const settings = settingsFactsFromRaw(SETTINGS[entry.settings ?? 'defaults'], FACTS_AT)
  const facts = collectCompatibilityFacts({
    at: FACTS_AT,
    shell: SHELLS[entry.shell](),
    detectShell: () => { throw new Error('compat fixture must not probe the desktop shell') },
    scope: SCOPES[entry.scope](),
    settings,
    settingsPath: '/nonexistent/compat-fixture-settings.json',
    system: SYSTEMS[entry.system ?? 'standard'](),
    env: {},
    platform: 'linux',
    arch: 'x64',
    ...entry.web === undefined ? {} : { web: entry.web },
    ...entry.webPanelPresent === undefined ? {} : { webPanelPresent: entry.webPanelPresent },
  })
  const inventory = compileCapabilityInventory(facts)
  const policy = compilePolicySnapshot(facts.settings, inventory.cacheKey, POLICY_AT)
  const decisions = compileCompatibilityDecisions(inventory, policy)
  const report = compileCompatReport({ inventory, policy, decisions, pluginVersion: PLUGIN_VERSION, generatedAt: REPORT_AT })
  return { facts, inventory, policy, decisions, report }
}

const INLINE_WIDTH = 160

function format(value, indent) {
  const compact = JSON.stringify(value)
  if (value === null || typeof value !== 'object' || compact.length + indent.length <= INLINE_WIDTH) return compact
  const inner = `${indent}  `
  const rows = Array.isArray(value)
    ? value.map(entry => `${inner}${format(entry, inner)}`)
    : Object.entries(value).filter(([, entry]) => entry !== undefined).map(([key, entry]) => `${inner}${JSON.stringify(key)}: ${format(entry, inner)}`)
  const [open, close] = Array.isArray(value) ? ['[', ']'] : ['{', '}']
  return `${open}\n${rows.join(',\n')}\n${indent}${close}`
}

/**
 * Stable on-disk form of a snapshot: JSON whose small objects (evidence rows, facts) stay on one
 * line, so the file remains reviewable and a changed fact is a one-line diff.
 */
export function snapshotText(value) {
  return `${format(JSON.parse(JSON.stringify(value)), '')}\n`
}

function decisionMap(report) {
  return Object.fromEntries(report.decisions.map(decision => [decision.feature, `${decision.status}:${decision.reasonCode}`]))
}

function carrierStatusMap(report) {
  const out = {}
  for (const [carrier, capabilities] of Object.entries(report.inventory.carriers)) {
    for (const [capability, value] of Object.entries(capabilities)) out[`${carrier}.${capability}`] = value.status
  }
  return out
}

function changedOnly(current, baseline) {
  return Object.fromEntries(Object.entries(current).filter(([key, value]) => baseline[key] !== value))
}

/**
 * Compact evidence for fixture variations. The baseline keeps one complete report snapshot; every
 * other fixture records its explicit input, normalized host/protocol/policy facts, and only the
 * decision/carrier statuses that differ from that baseline. This keeps the evidence reviewable
 * without copying the same 40k-character report shape for every coordinate in the matrix.
 */
export function variantEvidence(rows) {
  const baseline = rows.find(row => row.name === 'official-supported.full')
  if (baseline === undefined) throw new Error('compat fixture baseline is missing')
  const baselineDecisions = decisionMap(baseline.report)
  const baselineCarriers = carrierStatusMap(baseline.report)
  return {
    schema: 'dsh.browser.compat-variant-matrix/v1',
    baseline: baseline.name,
    fixtures: Object.fromEntries(rows.filter(row => row !== baseline).map(({ name, entry, report }) => [name, {
      input: {
        shell: entry.shell,
        scope: entry.scope,
        system: entry.system ?? 'standard',
        settings: entry.settings ?? 'defaults',
        ...entry.web !== undefined ? { web: entry.web } : {},
        ...entry.webPanelPresent !== undefined ? { webPanelPresent: entry.webPanelPresent } : {},
      },
      host: report.host,
      protocols: report.inventory.protocols,
      policy: report.policy,
      summary: report.summary,
      decisionChanges: changedOnly(decisionMap(report), baselineDecisions),
      carrierStatusChanges: changedOnly(carrierStatusMap(report), baselineCarriers),
    }])),
  }
}
