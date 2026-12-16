import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hostProfile } from '../lib/compat/host-profile.js'
import { probeHostProtocols } from '../lib/compat/protocol-probes.js'
import { readSettingsFacts, settingsFactsFromRaw } from '../lib/compat/settings-facts.js'
import { collectCompatibilityFacts } from '../lib/compat/collect-facts.js'
import { compatibilityHostProbes, registerCompatibilityHostProbes } from '../lib/compat/host-probes.js'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectCarrierFacts, carrierFactsCacheKey } from '../lib/compat/carrier-facts.js'

const shell = kind => ({
  kind,
  patchable: kind === 'official-supported' || kind === 'tauri',
  reason: `${kind} fixture`,
  recommendedCarrier: kind === 'official-supported' || kind === 'tauri' ? 'sidebar' : 'chrome',
  root: `/fixture/${kind}`,
  version: 'fixture-version',
})

test('HostProfile preserves shell classification without turning versions into capabilities', () => {
  const official = hostProfile({ shell: shell('official-supported'), platform: 'linux', arch: 'x64', at: '2026-01-01T00:00:00.000Z' })
  assert.equal(official.kind, 'official-supported')
  assert.equal(official.os, 'linux')
  assert.equal(official.arch, 'x64')
  assert.equal(official.patch.allowed, true)
  assert.equal(official.patch.surface, 'desktop-bridge')
  assert.equal(official.version, 'fixture-version')
  assert.equal(official.evidence[0].source, 'desktop-shell')

  const thirdParty = hostProfile({ shell: shell('third-party-shell'), platform: 'win32' })
  assert.equal(thirdParty.kind, 'third-party-shell')
  assert.equal(thirdParty.patch.allowed, false)
  assert.equal(thirdParty.patch.reasonCode, 'host-third-party-readonly')

  const tauri = hostProfile({ shell: shell('tauri'), platform: 'linux' })
  assert.equal(tauri.kind, 'tauri')
  assert.equal(tauri.patch.surface, 'tauri-host')
  assert.equal(tauri.patch.allowed, true)

  const web = hostProfile({ shell: shell('none'), web: true, platform: 'linux' })
  assert.equal(web.kind, 'web')
  assert.equal(web.patch.surface, 'web-client')
  assert.equal(web.patch.allowed, false)

  const webWithDesktop = hostProfile({ shell: shell('official-supported'), web: true, platform: 'linux' })
  assert.equal(webWithDesktop.kind, 'web')
  assert.equal(webWithDesktop.patch.surface, 'web-client')

  const none = hostProfile({ shell: shell('none'), platform: 'linux' })
  assert.equal(none.kind, 'none')
  assert.equal(none.patch.reasonCode, 'host-absent')
})

test('protocol probes serialize methods and modes as facts and tolerate an absent host', () => {
  const nativeViewsApi = { protocolVersion: 1, persistentSession: true, acquire() {}, attach() {}, command() {}, onState() {}, release() {} }
  const childTabs = { protocolVersion: 2, registerOwner() {}, onCreated() {}, onClosed() {}, adopt() {} }
  const browser = { acquire() {}, release() {}, onOpenRequested() {}, nativeViews: nativeViewsApi, childTabs, sidebarCompanion: { protocolVersion: 1, methods: ['nativeSlot', 'openReservedTab'] } }
  const result = probeHostProtocols({ dshDesktop: { protocolVersion: 1, browser } }, '2026-01-01T00:00:00.000Z')
  assert.deepEqual(result.protocols.browserBridge, {
    version: 1,
    methods: ['acquire', 'onOpenRequested', 'release'],
    errorCodes: [],
  })
  assert.deepEqual(result.protocols.nativeViews, { version: 1, methods: ['acquire', 'attach', 'command', 'onState', 'release'], persistentSession: true })
  assert.deepEqual(result.protocols.childTabs, { version: 2, modes: ['native-opener'], methods: ['adopt', 'onClosed', 'onCreated', 'registerOwner'] })
  assert.deepEqual(result.protocols.sidebarCompanion, { version: 1, methods: ['nativeSlot', 'openReservedTab'] })
  assert.equal(result.evidence.some(row => row.confidence === 'probed'), true)

  const absent = probeHostProtocols({})
  assert.deepEqual(absent.protocols, {})
  assert.equal(absent.evidence.every(row => row.confidence === 'absent'), true)
})

test('settings facts keep unreadable capability gates closed and hash the resolved document', () => {
  const defaults = settingsFactsFromRaw({})
  assert.equal(defaults.readable, true)
  assert.equal(defaults.gates.execute, false)
  assert.equal(defaults.gates.download, true)
  assert.equal(defaults.gates.credentialRead, true)
  assert.equal(defaults.gates.credentialWrite, true)
  assert.equal(defaults.gates.remoteView, false)
  assert.equal(defaults.gates.history, true)

  const malformed = settingsFactsFromRaw({ actions: 'yes', credentials: null })
  assert.equal(malformed.readable, false)
  assert.equal(malformed.gates.execute, false)
  assert.equal(malformed.gates.download, false)
  assert.equal(malformed.gates.credentialRead, false)
  assert.match(malformed.evidence[0].detail, /fail closed/)

  const left = settingsFactsFromRaw({ actions: { allowExecute: false }, browser: { channel: 'chrome' } })
  const right = settingsFactsFromRaw({ browser: { channel: 'chrome' }, actions: { allowExecute: false } })
  assert.equal(left.settingsHash, right.settingsHash)
  assert.notEqual(left.settingsHash, settingsFactsFromRaw({ actions: { allowExecute: true }, browser: { channel: 'chrome' } }).settingsHash)
})

test('carrier facts expose limitations and never treat an unprobed binary as available', () => {
  const host = hostProfile({ shell: shell('official-supported'), platform: 'linux', arch: 'x64' })
  const input = {
    host,
    protocols: {
      browserBridge: { version: 1, methods: ['acquire', 'release', 'onOpenRequested'], errorCodes: [] },
      nativeViews: { version: 1, persistentSession: true, methods: ['acquire', 'attach', 'command', 'onState', 'release'] },
      childTabs: { version: 1, modes: ['url-only'], methods: ['onRequested'] },
      sidebarCompanion: { version: 1, methods: ['nativeSlot'] },
    },
    webPanel: { present: true },
    system: {
      chrome: { detected: true, cdp: true, detail: 'fixture chrome CDP' },
      edge: { detected: false, detail: 'fixture edge absent' },
      electron: { detected: true },
    },
    at: '2026-01-01T00:00:00.000Z',
  }
  const facts = collectCarrierFacts(input)
  assert.equal(facts.sidebar.sidebar.status, 'available')
  assert.equal(facts.sidebar.nativeViews.status, 'available')
  assert.equal(facts.sidebar.childTabs.status, 'degraded')
  assert.deepEqual(facts.sidebar.childTabs.limitations, ['url-only', 'no-native-opener'])
  assert.equal(facts.sidebar.cdp.status, 'available')
  assert.equal(facts.webPanel.panel.status, 'available')
  assert.equal(facts.webPanel.cdp.status, 'available')
  assert.deepEqual(facts.webPanel.cdp.limitations, ['no-cdp', 'synthetic-dom-input'])
  assert.equal(facts.webPanel['visible-controllable-carrier'].status, 'available')
  assert.ok(facts.webPanel['visible-controllable-carrier'].limitations.includes('synthetic-dom-input'))
  assert.equal(facts.chrome.cdp.status, 'available')
  assert.equal(facts.edge.cdp.status, 'unavailable')
  assert.equal(facts.electron.cdp.status, 'unknown')
  assert.notEqual(facts.electron.cdp.status, 'available')
  assert.deepEqual(facts.electron.cdp.limitations, ['cdp-not-probed'])

  const legacy = collectCarrierFacts({
    ...input,
    protocols: { browserBridge: { version: 1, methods: ['acquire', 'release', 'onOpenRequested'], errorCodes: [] } },
  })
  assert.equal(legacy.sidebar.nativeViews.status, 'unavailable')
  assert.equal(legacy.sidebar.cdp.status, 'unknown')
  assert.deepEqual(legacy.sidebar.cdp.limitations, ['legacy-automation-endpoint-not-probed', 'nativeViews-unavailable'])

  const key = carrierFactsCacheKey(input)
  assert.equal(carrierFactsCacheKey({ ...input, at: '2026-02-02T00:00:00.000Z' }), key)
  assert.notEqual(carrierFactsCacheKey({ ...input, system: { ...input.system, electron: { detected: true, cdp: true } } }), key)
})


test('readSettingsFacts reads without repairing and fails closed for malformed JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-settings-facts-'))
  const file = join(dir, 'settings.json')
  writeFileSync(file, '{bad json')
  const facts = readSettingsFacts({ path: file, at: '2026-01-01T00:00:00.000Z' })
  assert.equal(facts.readable, false)
  assert.equal(facts.gates.execute, false)
  assert.match(facts.evidence[0].detail, /not valid JSON/)

  const missing = readSettingsFacts({ path: join(dir, 'missing.json') })
  assert.equal(missing.readable, true)
  assert.equal(missing.gates.execute, false)
  assert.match(missing.evidence[0].detail, /first-run defaults/)
})

test('collectCompatibilityFacts aggregates fixture facts without real machine probes', () => {
  const host = hostProfile({ shell: shell('tauri'), platform: 'linux', arch: 'arm64' })
  const settings = settingsFactsFromRaw({ actions: { allowDownload: false } })
  const result = collectCompatibilityFacts({
    host,
    scope: {},
    settings,
    system: {
      chrome: { detected: false },
      edge: { detected: false },
      electron: { detected: true, cdp: true },
    },
    at: '2026-01-01T00:00:00.000Z',
  })
  assert.equal(result.host.kind, 'tauri')
  assert.equal(result.settings.gates.download, false)
  assert.equal(result.carriers.electron.cdp.status, 'available')
  assert.equal(result.carriers.sidebar.sidebar.status, 'unknown')
  assert.equal(result.carriers.webPanel.panel.status, 'unknown')

  const webResult = collectCompatibilityFacts({
    web: true,
    shell: shell('official-supported'),
    scope: {},
    settings,
    system: { chrome: { detected: false }, edge: { detected: false }, electron: { detected: false } },
  })
  assert.equal(webResult.host.kind, 'web')
  assert.equal(webResult.carriers.webPanel.panel.status, 'available')

  const noPanelResult = collectCompatibilityFacts({
    host,
    scope: {},
    settings,
    system: { chrome: { detected: false }, edge: { detected: false }, electron: { detected: false } },
    webPanelPresent: false,
  })
  assert.equal(noPanelResult.carriers.webPanel.panel.status, 'unavailable')
  assert.equal(result.generatedAt, '2026-01-01T00:00:00.000Z')
  assert.match(result.cacheKey, /^sha256:/)
})


test('sidebar native and child capabilities require the renderer companion declaration', () => {
  const host = hostProfile({ shell: shell('official-supported'), platform: 'linux', arch: 'x64' })
  const protocols = {
    browserBridge: { version: 1, methods: ['acquire', 'release', 'onOpenRequested'], errorCodes: [] },
    nativeViews: { version: 1, persistentSession: true, methods: ['acquire', 'attach', 'command', 'onState', 'release'] },
    childTabs: { version: 2, modes: ['native-opener'], methods: ['registerOwner', 'onCreated', 'onClosed', 'adopt'] },
  }
  const unprobed = collectCarrierFacts({ host, protocols, at: '2026-01-01T00:00:00.000Z' })
  assert.equal(unprobed.sidebar.nativeViews.status, 'unknown')
  assert.equal(unprobed.sidebar.childTabs.status, 'unknown')
  assert.ok(unprobed.sidebar.nativeViews.limitations.includes('sidebar-companion-unprobed'))

  const absent = collectCarrierFacts({
    host,
    protocols: { ...protocols, sidebarCompanion: { version: 1, methods: [] } },
    at: '2026-01-01T00:00:00.000Z',
  })
  assert.equal(absent.sidebar.nativeViews.status, 'unavailable')
  assert.equal(absent.sidebar.childTabs.status, 'unavailable')
  assert.ok(absent.sidebar.nativeViews.limitations.includes('sidebar-companion-missing:nativeSlot'))
  assert.ok(absent.sidebar.childTabs.limitations.includes('sidebar-companion-missing:openReservedTab'))
})

test('collectCompatibilityFacts merges a declared endpoint companion without replacing direct protocol facts', () => {
  const facts = collectCompatibilityFacts({
    at: '2026-01-01T00:00:00.000Z',
    shell: shell('official-supported'),
    scope: {},
    settings: settingsFactsFromRaw({}, '2026-01-01T00:00:00.000Z'),
    system: { chrome: { detected: false }, edge: { detected: false }, electron: { detected: false } },
    sidebarCompanion: { status: 'declared', methods: ['nativeSlot'], detail: 'fixture endpoint declaration' },
    webPanelPresent: false,
  })
  assert.deepEqual(facts.protocols.sidebarCompanion, { version: 1, methods: ['nativeSlot'] })
  assert.equal(facts.protocolEvidence.some(row => row.source === 'bridge-endpoint-probe' && row.confidence === 'probed'), true)
})



test('a host override does not evaluate machine shell probes', () => {
  const host = hostProfile({ shell: shell('tauri'), platform: 'linux', arch: 'arm64' })
  const facts = collectCompatibilityFacts({
    host,
    probes: { detectShell: () => { throw new Error('host probe should not run') } },
    scope: {},
    settings: settingsFactsFromRaw({}, '2026-01-01T00:00:00.000Z'),
    system: { chrome: { detected: false }, edge: { detected: false }, electron: { detected: false } },
    at: '2026-01-01T00:00:00.000Z',
  })
  assert.equal(facts.host, host)
})

test('an electron automation probe can prove the managed automation surface without inventing Chrome/Edge facts', () => {
  const facts = collectCompatibilityFacts({
    at: '2026-01-01T00:00:00.000Z',
    shell: shell('official-supported'),
    probes: {
      detectBrowser: () => undefined,
      hasElectronRuntime: () => true,
      probeElectronAutomation: () => true,
    },
    scope: {},
    settings: settingsFactsFromRaw({}, '2026-01-01T00:00:00.000Z'),
    env: {},
    platform: 'linux',
  })
  assert.equal(facts.carriers.electron.cdp.status, 'available')
  assert.equal(facts.carriers.electron.cdp.limitations.length, 0)
  assert.equal(facts.carriers.chrome.cdp.status, 'unavailable', 'Chrome/Edge still require their own evidence')
})

test('a failed electron automation probe does not erase binary detection but cannot claim CDP', () => {
  const facts = collectCompatibilityFacts({
    at: '2026-01-01T00:00:00.000Z',
    shell: shell('official-supported'),
    probes: {
      detectBrowser: () => undefined,
      hasElectronRuntime: () => true,
      probeElectronAutomation: () => false,
    },
    scope: {},
    settings: settingsFactsFromRaw({}, '2026-01-01T00:00:00.000Z'),
    env: {},
    platform: 'linux',
  })
  assert.equal(facts.carriers.electron.cdp.status, 'unknown')
  assert.ok(facts.carriers.electron.cdp.limitations.includes('cdp-not-probed'))
})

test('host probes are composition input and missing binary probes stay honestly unknown', () => {
  const settings = settingsFactsFromRaw({}, '2026-01-01T00:00:00.000Z')
  const missing = collectCompatibilityFacts({
    at: '2026-01-01T00:00:00.000Z',
    shell: shell('official-supported'),
    probes: {},
    scope: {},
    settings,
    env: {},
    platform: 'linux',
  })
  assert.equal(missing.carriers.chrome.cdp.status, 'unknown')
  assert.equal(missing.carriers.edge.cdp.status, 'unknown')
  assert.equal(missing.carriers.electron.cdp.status, 'unknown')
  assert.ok(missing.carriers.chrome.cdp.limitations.includes('not-probed'))
  assert.throws(() => collectCompatibilityFacts({ probes: {}, scope: {}, settings }), /host probes are not registered/)
})

test('registered host probes nest by composition lifetime', t => {
  const outerProbes = {
    detectShell: () => shell('tauri'),
    detectBrowser: () => undefined,
    hasElectronRuntime: () => false,
  }
  const innerProbes = {
    detectShell: () => shell('official-supported'),
    detectBrowser: kind => kind === 'chrome' ? { path: '/fixture/chrome' } : undefined,
    hasElectronRuntime: () => true,
    readSidebarCompanion: () => ({ status: 'declared', methods: ['nativeSlot'], detail: 'fixture companion' }),
  }
  const disposeOuter = registerCompatibilityHostProbes(outerProbes)
  const disposeInner = registerCompatibilityHostProbes(innerProbes)
  t.after(() => { disposeInner(); disposeOuter() })
  assert.equal(compatibilityHostProbes(), innerProbes)
  const facts = collectCompatibilityFacts({
    at: '2026-01-01T00:00:00.000Z',
    settings: settingsFactsFromRaw({}, '2026-01-01T00:00:00.000Z'),
    env: {},
    platform: 'linux',
  })
  assert.equal(facts.host.kind, 'official-supported')
  assert.equal(facts.carriers.chrome.cdp.status, 'unknown', 'executable detection alone does not prove CDP')
  assert.equal(facts.carriers.edge.cdp.status, 'unavailable')
  assert.equal(facts.protocols.sidebarCompanion.methods.includes('nativeSlot'), true)
  disposeInner()
  assert.equal(compatibilityHostProbes(), outerProbes)
})


test('unsupported settings schemas are unreadable facts with closed gates', () => {
  const facts = settingsFactsFromRaw({ schema: 'dsh.browser.settings/v99', actions: { allowExecute: true, allowDownload: true }, credentials: { allowRead: true } })
  assert.equal(facts.readable, false)
  assert.equal(facts.gates.execute, false)
  assert.equal(facts.gates.download, false)
  assert.equal(facts.gates.credentialRead, false)
  assert.match(facts.evidence[0].detail, /unsupported settings schema/)
})
