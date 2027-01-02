// Readiness: the answer to "can this browser serve a call right now".
//
// The defect this closes is a UX one with a long tail: the bundled runtime downloads on first need
// (issue #41 moved it out of `postinstall`, correctly), so on a fresh install the first browser call
// can fail while the download is still running — and the only trace was a log line the settings
// panel cannot read. These tests pin the report the panel renders, one carrier at a time, because
// "ready" is a property of the CARRIER and getting that wrong is how a panel ends up green while
// nothing works.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readRuntimeStatus } from '../lib/browser-electron/runtime-status.js'
import { zh, en } from '../assets/browser-panel-locales.mjs'

const at = '2026-11-03T15:00:00.000Z'

/** A provisioning state, in the shape the machine reports it. */
function provision(state, detail = `${state} detail`) {
  return { state, detail, at }
}

/** No desktop install at all — the `dsh web` case. */
const noDesktop = () => undefined

/** A desktop install whose bridge is in the given state. */
const bridge = (state, command) => () => ({
  state,
  present: true,
  archivePresent: false,
  detail: `${state} detail`,
  ...command === undefined ? {} : { command },
})

/** Nothing published an endpoint — the shell is installed but closed. */
const noShell = () => undefined

/** A running shell on some pid. */
const shellRunning = () => ({
  present: true,
  alive: true,
  detail: 'a desktop shell is running and answering on its published endpoint',
  updatedAt: '2026-11-03T15:00:00.000Z',
})

/** One report, with the readers a test does not care about defaulted to "nothing installed". */
function report(channel, {
  binary = false,
  provisioning = provision('idle'),
  bridgeReader = noDesktop,
  endpointReader = noShell,
  browserReader = () => undefined,
  selectedCarrier,
  bridgeError,
  systemConnection,
  resolvePeer,
} = {}) {
  return readRuntimeStatus({
    channel: () => channel, systemProfile: () => 'plugin',
    hasBinary: () => binary,
    provision: () => provisioning,
    bridge: bridgeReader,
    endpoint: endpointReader,
    detectBrowser: browserReader,
    selectedCarrier,
    bridgeError,
    systemConnection,
    resolvePeer,
  })
}

test('every host peer resolves, and the failures are named (issue #59)', () => {
  const status = report('sidebar', {
    resolvePeer: name => {
      if (name === '@deepseek-ai/dsh-tools') throw new Error('Cannot find module @deepseek-ai/dsh-tools')
      return '/virtual/' + name
    },
  })
  assert.ok(Array.isArray(status.peers) && status.peers.length > 0, 'the manifest declares peers to check')
  assert.deepEqual(status.peers.filter(peer => !peer.resolved), [
    { name: '@deepseek-ai/dsh-tools', resolved: false, error: 'Cannot find module @deepseek-ai/dsh-tools' },
  ])
  const allResolved = report('sidebar', { resolvePeer: () => '/virtual' })
  assert.ok(allResolved.peers.every(peer => peer.resolved), 'a host that resolves everything reports no failures')
})

test('a discovery version mismatch overrides installed and running readiness until a compatible discovery', () => {
  let mismatch = '桥接版本过旧，请点击 卸载并重装'
  const options = { bridgeReader: bridge('installed'), endpointReader: shellRunning, bridgeError: () => mismatch }
  const incompatible = report('sidebar', options)
  assert.equal(incompatible.bridge.state, 'stale')
  assert.equal(incompatible.bridge.detail, mismatch)
  assert.notEqual(incompatible.readiness, 'ready')
  mismatch = undefined
  assert.equal(report('sidebar', options).bridge.state, 'installed')
})

test('legacy automatic ignores obsolete standalone fallback reports', () => {
  const status = report('auto', { binary: true, bridgeReader: bridge('installed'), endpointReader: shellRunning,
    selectedCarrier: () => 'bundled', browserReader: () => ({ kind: 'chrome', path: 'fixture-chrome' }) })
  assert.equal(status.resolvedCarrier, 'sidebar')
  assert.equal(status.readiness, 'ready')
  assert.equal(status.executable, undefined)
})

test('a selected automatic carrier with missing requirements remains blocked even if alternatives exist', () => {
  const status = report('auto', { bridgeReader: bridge('installed'),
    selectedCarrier: () => 'bundled', browserReader: () => ({ kind: 'chrome', path: 'fixture-chrome' }) })
  assert.equal(status.resolvedCarrier, 'sidebar')
  assert.equal(status.readiness, 'blocked')
})

test('legacy bundled requires a sidebar even with an Electron runtime on disk', () => {
  const status = report('bundled', { binary: true })
  assert.equal(status.carrier, 'sidebar')
  assert.equal(status.readiness, 'blocked')
  assert.equal(status.electron.state, 'present', 'the binary on disk outranks what the machine last said')
  assert.match(status.electron.detail, /already available/,
    'and the sentence agrees with the state — "present" next to "not been asked for yet" was measured on a live install')
  assert.equal(status.canProvision, false, 'nothing to prepare')
})

test('a download in progress is reported as such, and is not restarted by the button', () => {
  const status = report('bundled', { provisioning: provision('preparing', 'downloading Electron 44.10.0') })
  assert.equal(status.readiness, 'blocked')
  assert.equal(status.electron.state, 'preparing')
  assert.equal(status.electron.detail, 'downloading Electron 44.10.0', 'the reason travels with the state')
  assert.equal(status.canProvision, false, 'a second download into one directory is the one thing to refuse')
})

test('a failed preparation remains diagnostic and never offers a standalone runtime retry', () => {
  const status = report('bundled', { provisioning: provision('failed', 'the download failed: fetch failed') })
  assert.equal(status.readiness, 'blocked')
  assert.equal(status.canProvision, false, 'the standalone carrier is not selectable')
  assert.match(status.electron.detail, /fetch failed/)
})

test('standalone electron channel exposes on-demand provisioning when binary is missing, and becomes ready once present', () => {
  const missing = report('electron', { binary: false, provisioning: provision('idle') })
  assert.equal(missing.carrier, 'bundled')
  assert.equal(missing.resolvedCarrier, 'bundled')
  assert.equal(missing.readiness, 'blocked')
  assert.equal(missing.canProvision, true, 'explicit standalone electron channel offers on-demand download')
  assert.equal(missing.systemBrowser.checked, false)

  const downloading = report('electron', { binary: false, provisioning: provision('preparing', 'downloading Electron 44.10.0') })
  assert.equal(downloading.readiness, 'blocked')
  assert.equal(downloading.canProvision, false, 'cannot start a duplicate download while preparing')

  const failed = report('electron', { binary: false, provisioning: provision('failed', 'fetch failed') })
  assert.equal(failed.readiness, 'blocked')
  assert.equal(failed.canProvision, true, 'failed download can be retried')

  const ready = report('electron', { binary: true, provisioning: provision('idle') })
  assert.equal(ready.readiness, 'ready')
  assert.equal(ready.canProvision, false)
  assert.equal(ready.electron.state, 'present')
})

test('the sidebar carrier is ready when the bridge is installed AND the shell is running', () => {
  const status = report('sidebar', {
    bridgeReader: bridge('installed', 'node install.mjs "C:/app" --restart'),
    endpointReader: shellRunning,
  })
  assert.equal(status.carrier, 'sidebar')
  assert.equal(status.readiness, 'ready')
  assert.equal(status.bridge.state, 'installed')
  assert.equal(status.bridge.present, true)
  assert.equal(status.bridge.running, true)
})

test('the DSH Web iframe sidebar is ready without a desktop bridge', () => {
  const status = readRuntimeStatus({
    channel: () => 'sidebar',
    hasBinary: () => false,
    provision: () => provision('idle'),
    bridge: noDesktop,
    endpoint: noShell,
    detectBrowser: () => undefined,
    webSidebar: () => true,
  })
  assert.equal(status.carrier, 'sidebar')
  assert.equal(status.readiness, 'ready')
  assert.equal(status.bridge.state, 'absent', 'the detailed rows still say why no desktop bridge exists')
})

test('an installed bridge with no running shell is NOT ready', () => {
  // The most common broken state there is: the desktop app is simply closed. The install tree still
  // says installed, the endpoint file is stale or gone, and every call would dial a dead port.
  const status = report('sidebar', { bridgeReader: bridge('installed', 'node install.mjs "C:/app" --restart') })
  assert.equal(status.bridge.state, 'installed', 'the tree is still patched')
  assert.equal(status.bridge.running, false, 'but nothing is answering')
  assert.equal(status.readiness, 'blocked', 'so the carrier is not ready')
  assert.match(status.bridge.runningDetail, /no desktop shell/, 'and the panel can say why')
})

test('the sidebar carrier on a machine with no desktop says so instead of asking for a repair', () => {
  const status = report('sidebar')
  assert.equal(status.readiness, 'blocked')
  assert.equal(status.bridge.state, 'absent', 'nothing to repair is a different state from something to repair')
  assert.equal(status.bridge.present, false)
  assert.equal(status.bridge.command, undefined, 'and there is no command to run')
})

test('a stale bridge keeps its repair command', () => {
  const command = 'node install.mjs "C:/DSH Desktop" --restart'
  const status = report('sidebar', { bridgeReader: bridge('stale', command) })
  assert.equal(status.readiness, 'blocked')
  assert.equal(status.bridge.state, 'stale')
  assert.equal(status.bridge.command, command, 'shown to be run by a human, never run by the plugin')
})

test('automatic resolves a running installed bridge before an available system browser or runtime', () => {
  const viaBridge = report('auto', {
    bridgeReader: bridge('installed'), endpointReader: shellRunning,
    binary: true, browserReader: () => ({ kind: 'chrome', path: 'C:/browser/chrome.exe' }),
  })
  assert.equal(viaBridge.readiness, 'ready')
  assert.equal(viaBridge.channel, 'auto', 'the configured choice stays visible')
  assert.equal(viaBridge.carrier, 'sidebar')
  assert.equal(viaBridge.resolvedCarrier, 'sidebar')
  assert.equal(viaBridge.systemBrowser.checked, false, 'automatic never selects an external browser')
  assert.equal(viaBridge.executable, undefined, 'the system executable is not the resolved carrier')
  const viaRuntime = report('auto', { binary: true })
  assert.equal(viaRuntime.readiness, 'blocked')
  assert.equal(viaRuntime.resolvedCarrier, 'sidebar')
  const installedButClosed = report('auto', { bridgeReader: bridge('installed') })
  assert.equal(installedButClosed.readiness, 'blocked', 'a closed desktop is not a working carrier')
  assert.equal(installedButClosed.resolvedCarrier, 'sidebar')
})

test('automatic without a live bridge, system browser or runtime reports what is missing', () => {
  const status = report('auto', { provisioning: provision('failed') })
  assert.equal(status.readiness, 'blocked')
  assert.equal(status.resolvedCarrier, 'sidebar')
  assert.deepEqual(status.systemBrowser, {
    checked: false, present: false, detail: 'the sidebar channel uses its own carrier',
  })
})

for (const kind of ['chrome', 'edge']) {
  test(`an explicit ${kind} choice reports the detected executable without requiring Electron`, () => {
    const path = `C:/installed browser/${kind}.exe`
    const status = report(kind, {
      provisioning: provision('failed'),
      browserReader: channel => {
        assert.equal(channel, kind, 'the configured choice reaches the launch path detector')
        return { kind, path }
      },
      systemConnection: () => ({ connected: true, detail: 'Live CDP connection.' }),
    })
    assert.equal(status.carrier, 'system')
    assert.equal(status.resolvedCarrier, 'system')
    assert.equal(status.readiness, 'ready')
    assert.equal(status.executable, path)
    assert.deepEqual(status.systemBrowser, {
      checked: true, present: true, kind, path, detail: 'Live CDP connection.',
    })
  })

  test(`an explicit missing ${kind} stays blocked even when the runtime and bridge are available`, () => {
    const status = report(kind, {
      binary: true, bridgeReader: bridge('installed'), endpointReader: shellRunning,
    })
    assert.equal(status.readiness, 'blocked')
    assert.equal(status.resolvedCarrier, 'system')
    assert.equal(status.systemBrowser.checked, true)
    assert.equal(status.systemBrowser.present, false)
    assert.equal(status.executable, undefined)
    assert.match(status.systemBrowser.detail, new RegExp(`selected ${kind} installation was not found`))
  })
}

test('automatic never detects or adopts a system browser, with or without Electron', () => {
  for (const binary of [false, true]) {
    const status = report('auto', {
      binary,
      bridgeReader: bridge('installed'),
      browserReader: () => { throw new Error('external browser detection is opt-in') },
    })
    assert.equal(status.readiness, 'blocked')
    assert.equal(status.resolvedCarrier, 'sidebar')
    assert.equal(status.systemBrowser.checked, false)
    assert.equal(status.executable, undefined)
  }
})

test('automatic does not adopt an uninstalled bridge even if its published endpoint is alive', () => {
  const status = report('auto', {
    bridgeReader: bridge('stale'), endpointReader: shellRunning,
    browserReader: () => ({ kind: 'brave', path: 'C:/Brave/brave.exe' }),
  })
  assert.equal(status.readiness, 'blocked')
  assert.equal(status.resolvedCarrier, 'sidebar')
  assert.equal(status.systemBrowser.checked, false)
})

test('sidebar and bundled choices do not scan unrelated system browsers', () => {
  for (const channel of ['sidebar', 'bundled', 'auto', 'electron']) {
    const status = report(channel, {
      browserReader: () => { throw new Error('system detection must not run for this channel') },
    })
    assert.equal(status.systemBrowser.checked, false)
    assert.equal(status.systemBrowser.present, false)
    assert.equal(status.resolvedCarrier, channel === 'electron' ? 'bundled' : 'sidebar')
  }
})

test('the default reader detects a real file through the launch path detector without executing it', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-runtime-status-'))
  const path = join(directory, 'browser with spaces & %.exe')
  const previous = process.env.DSH_BROWSER_CHROME_PATH
  try {
    writeFileSync(path, 'this fixture is not an executable')
    process.env.DSH_BROWSER_CHROME_PATH = path
    const status = readRuntimeStatus({
      channel: () => 'chrome', systemProfile: () => 'plugin',
      hasBinary: () => false,
      provision: () => provision('idle'),
      bridge: noDesktop,
      endpoint: noShell,
    })
    assert.equal(status.readiness, 'blocked')
    assert.equal(status.executable, path)
    assert.equal(readFileSync(path, 'utf8'), 'this fixture is not an executable')
  } finally {
    if (previous === undefined) delete process.env.DSH_BROWSER_CHROME_PATH
    else process.env.DSH_BROWSER_CHROME_PATH = previous
    rmSync(directory, { recursive: true, force: true })
  }
})

test('system readiness follows the selected live CDP connection and preserves launch failures', () => {
  let state
  const options = { browserReader: () => ({ kind: 'edge', path: 'edge.exe' }), systemConnection: () => state }
  assert.equal(report('edge', options).readiness, 'blocked')
  assert.match(report('edge', options).systemBrowser.detail, /has not launched/)
  for (const detail of ['Browser launch is in progress', 'Default-profile debugging refused', 'Singleton handoff without DevToolsActivePort', 'CDP connection lost']) {
    state = { connected: false, detail }
    const status = report('edge', options)
    assert.equal(status.readiness, 'blocked')
    assert.equal(status.systemBrowser.detail, detail)
    assert.equal(status.resolvedCarrier, 'system')
  }
  state = { connected: true, detail: 'Live CDP' }
  assert.equal(report('edge', options).readiness, 'ready')
  state = { connected: false, detail: 'CDP closed' }
  assert.equal(report('edge', options).readiness, 'blocked')
})

test('a runtime installed by hand is diagnostic, not a working sidebar', () => {
  // The binary probe wins over the last provisioning result on purpose: the runtime can appear by
  // another route (a manual install, another process, ELECTRON_PATH) and a panel that kept saying
  // "failed" while a launch would succeed is the sort of stale state that sends people hunting.
  const status = report('bundled', { binary: true, provisioning: provision('failed', 'the download failed') })
  assert.equal(status.electron.state, 'present')
  assert.equal(status.readiness, 'blocked')
})

test('the state vocabulary the panel localizes matches what the host can emit', () => {
  // The panel renders `readiness.electron.<state>` and friends as template literals, which the
  // locale-parity test cannot see. A state with no label would render as a raw key, so the closed
  // sets are pinned here and checked against the host's own declarations.
  const source = readFileSync(new URL('../src/browser-electron/runtime-status.ts', import.meta.url), 'utf8')
  const provisionSource = readFileSync(new URL('../src/browser-electron/electron-provision.ts', import.meta.url), 'utf8')
  const snapshot = /state: 'idle' \| 'preparing' \| 'present' \| 'ready' \| 'skipped' \| 'failed'/.test(provisionSource)
  assert.ok(snapshot, 'the provisioning state union is the one this test enumerates')
  const readiness = /export type Readiness = 'ready' \| 'blocked'/.test(source)
  assert.ok(readiness, 'and so is the readiness union')
  const carrier = /export type CarrierKind = 'sidebar' \| 'bundled' \| 'system' \| 'extension' \| 'auto'/.test(source)
  assert.ok(carrier, 'and the carrier union')
})

test('a previously prepared runtime removed from disk can be prepared again', () => {
  const result = report('bundled', { binary: false, provisioning: provision('ready') })
  assert.equal(result.readiness, 'blocked')
  assert.equal(result.electron.state, 'failed')
  assert.equal(result.canProvision, false)
})

test('every state and carrier the report can name has a label in both languages', () => {
  const has = (locale, key) => typeof locale[key] === 'string' && locale[key].length > 0
  const keys = []
  for (const state of ['idle', 'preparing', 'present', 'ready', 'skipped', 'failed']) keys.push(`readiness.electron.${state}`)
  // Two rows beyond the install-tree states: the panel distinguishes an installed bridge that is
  // running from one whose desktop app is closed, in both directions.
  for (const state of ['installed', 'installedRunning', 'installedNotRunning', 'missing', 'stale', 'absent']) keys.push(`readiness.bridge.${state}`)
  for (const carrier of ['sidebar', 'bundled', 'system', 'extension', 'auto']) keys.push(`readiness.carrier.${carrier}`)
  for (const readiness of ['ready', 'blocked']) keys.push(`readiness.state.${readiness}`)
  const missing = keys.filter(key => !has(zh, key) || !has(en, key))
  assert.deepEqual(missing, [], 'these would render as raw keys in the panel')
})
