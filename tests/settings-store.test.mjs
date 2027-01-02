// Plugin settings document: defaults, tolerant parsing, persistence, and the
// live switch that makes the panel's choices take effect without a restart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { HistoryStore } from '../lib/host/history-store.js'
import { DEFAULT_SETTINGS, SettingsStore, resolveSettings } from '../lib/host/settings-store.js'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { executionAuthorityForSettings } from '../lib/compat/execution-authority.js'

/** A unique settings file per test. */
function settingsFile() {
  return join(mkdtempSync(join(tmpdir(), 'dsh-settings-')), 'settings.json')
}

/** Read the history file, or '' when it does not exist yet. */
function readHistory(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/** Poll until fn() is truthy or the budget runs out. */
async function waitFor(fn, ms = 3000) {
  const deadline = Date.now() + ms
  for (;;) {
    if (await fn()) return true
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Host stub answering the document acknowledgement and URL/title probes. */
function makeHost() {
  let loads = 0
  let current = 'about:blank'
  return {
    createView() {
      return {
        id: 'view1',
        async sendCommand(method, params) {
          if (method === 'Page.navigate') { loads += 1; current = params.url; return { frameId: 'main', loaderId: String(loads) } }
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: String(loads), url: current } } }
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
          if (method === 'Runtime.evaluate') {
            const expr = params.expression ?? ''
            if (expr === 'document.readyState' || expr.includes('DOMContentLoaded')) return { result: { value: 'complete' } }
            if (expr.includes('document.title')) return { result: { value: `${current}\u0000Example` } }
            return { result: { value: { ok: true } } }
          }
          return {}
        },
      }
    },
    destroyView() {}, showView() {}, groupView() {}, onUserAction() {},
  }
}

test('a missing file resolves to the documented defaults', () => {
  const store = new SettingsStore(settingsFile())
  assert.deepEqual(store.get(), DEFAULT_SETTINGS)
  assert.equal(store.get().browser.channel, 'sidebar', 'native windows require an explicit external browser choice')
  assert.equal(store.get().history.enabled, true, 'history records by default')
  assert.equal(store.get().ui.autoExpandOnce, true, 'auto-expand is once-per-task by default')
  assert.equal(store.get().ui.closeWithSession, false, 'closing the interface is not the default end of a session')
  assert.equal(store.get().ui.quiet, false, 'quiet mode is opt-in: the default shares the window with the human')
  assert.equal(store.get().bridge.autoInstall, false, 'bridge maintenance is explicit by default')
})

for (const [installed, expected] of [
  [['edge', 'chrome'], 'edge'], [['edge'], 'edge'], [['chrome'], 'chrome'], [[], 'sidebar'],
]) test(`fresh Desktop selects ${expected} with ${installed.join(', ') || 'no browser'} installed`, () => {
  const file = settingsFile()
  const store = new SettingsStore(file)
  store.initializeDesktopBrowser(channel => installed.includes(channel))
  const saved = new SettingsStore(file).get().browser
  assert.equal(saved.channel, expected)
  assert.equal(saved.systemProfile, 'user')
  if (!installed.length) assert.equal(readHistory(file), '')
})

test('Desktop preserves saved settings, concurrent changes and unreadable documents', () => {
  const file = settingsFile()
  const store = new SettingsStore(file)
  store.initializeDesktopBrowser(() => {
    store.update({ browser: { channel: 'chrome', systemProfile: 'plugin' } })
    return true
  })
  assert.equal(store.get().browser.systemProfile, 'plugin')
  assert.equal(store.get().browser.channel, 'chrome')
  for (const content of ['{"browser":{"channel":"sidebar"}}', '{invalid']) {
    writeFileSync(file, content)
    const probes = []
    store.initializeDesktopBrowser(channel => { probes.push(channel); return true })
    assert.deepEqual(probes, [])
    assert.equal(readHistory(file), content)
  }
})

test('Edge and Chrome default to the extension and keep a deliberate separate-profile choice', () => {
  for (const channel of ['chrome', 'edge']) {
    assert.equal(resolveSettings({ browser: { channel } }).browser.systemProfile, 'user')
    const store = new SettingsStore(settingsFile())
    assert.equal(store.update({ browser: { channel } }).browser.systemProfile, 'user')
    store.update({ browser: { systemProfile: 'plugin' } })
    assert.equal(new SettingsStore(store.path()).get().browser.systemProfile, 'plugin')
    assert.equal(resolveSettings({ browser: { channel, systemProfile: 'typo' } }).browser.channel, 'sidebar')
  }
})

test('persistent audit is opt-in and malformed sections cannot enable it', () => {
  assert.equal(resolveSettings({}).audit.persist, false)
  assert.equal(resolveSettings({ audit: { persist: true } }).audit.persist, true)
  assert.equal(resolveSettings({ audit: false }).audit.persist, false)
  assert.equal(resolveSettings({ audit: { persist: 'true' } }).audit.persist, false)
  assert.equal(resolveSettings({ audit: { persist: true, maxEntries: 25, maxAgeDays: 7 } }).audit.maxEntries, 25)
})

test('bridge automatic-install compatibility defaults remain off', () => {
  for (const raw of [undefined, {}, { bridge: {} }, { bridge: { autoInstall: 'true' } }]) {
    assert.equal(resolveSettings(raw).bridge.autoInstall, false)
  }
  assert.equal(resolveSettings({ bridge: { autoInstall: true } }).bridge.autoInstall, true, 'historical preference remains readable without activating runtime installation')
})

test('quiet mode is opt-in, and a mistyped value cannot turn it on', () => {
  // Presentation policy, not a capability gate: a document that predates the switch, or a
  // hand-edited `"true"`, must keep the documented default (off) rather than quietly making
  // every operation stop presenting itself.
  assert.equal(resolveSettings({}).ui.quiet, false, 'absent keeps the default')
  assert.equal(resolveSettings({ ui: {} }).ui.quiet, false, 'an existing section without the key keeps it too')
  assert.equal(resolveSettings({ ui: { quiet: true } }).ui.quiet, true, 'the switch is honoured when present')
  assert.equal(resolveSettings({ ui: { quiet: 'true' } }).ui.quiet, false, 'a string is not a boolean')
})

test('partial and mistyped fields fall back per field, unknown keys are dropped', () => {
  const resolved = resolveSettings({
    history: { enabled: false, maxEntries: 'lots', maxAgeDays: 7 },
    ui: { virtualCursor: false },
    somethingElse: { sneaky: true },
  })
  assert.equal(resolved.history.enabled, false, 'valid boolean kept')
  assert.equal(resolved.history.maxEntries, DEFAULT_SETTINGS.history.maxEntries, 'mistyped number falls back')
  assert.equal(resolved.history.maxAgeDays, 7)
  assert.equal(resolved.ui.virtualCursor, false)
  assert.equal(resolved.ui.autoExpandOnce, true, 'untouched field keeps its default')
  assert.equal('somethingElse' in resolved, false, 'unknown sections are not smuggled through')
})

test('update merges, persists, and reads back', () => {
  const file = settingsFile()
  const store = new SettingsStore(file)
  store.update({ history: { enabled: false } })
  store.update({ ui: { autoExpandOnce: false } })

  const reread = new SettingsStore(file).get()
  assert.equal(reread.history.enabled, false, 'first patch persisted')
  assert.equal(reread.history.maxEntries, DEFAULT_SETTINGS.history.maxEntries, 'merge kept sibling fields')
  assert.equal(reread.ui.autoExpandOnce, false, 'second patch persisted')

  const onDisk = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(onDisk.history.enabled, false)
})



test('independent processes serialize read-merge-write settings updates', async () => {
  const file = settingsFile()
  const moduleUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '../lib/host/settings-store.js')).href
  const child = `
    import { SettingsStore } from ${JSON.stringify(moduleUrl)}
    const [file, worker] = process.argv.slice(1)
    new SettingsStore(file).update(worker === '0'
      ? { history: { enabled: false } }
      : worker === '1'
        ? { ui: { autoExpandOnce: false } }
        : worker === '2'
          ? { cookies: { persist: false } }
          : { vision: { strategy: 'nonVisual' } })
  `
  await Promise.all(Array.from({ length: 4 }, (_, worker) => new Promise((resolve, reject) => {
    const spawned = spawn(process.execPath, ['--input-type=module', '-e', child, file, String(worker)], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    spawned.stderr.on('data', chunk => { stderr += chunk })
    spawned.on('error', reject)
    spawned.on('close', code => code === 0 ? resolve() : reject(new Error(stderr)))
  })))
  const merged = new SettingsStore(file).get()
  assert.equal(merged.history.enabled, false)
  assert.equal(merged.ui.autoExpandOnce, false)
  assert.equal(merged.cookies.persist, false)
  assert.equal(merged.vision.strategy, 'nonVisual')
})

test('a malformed file refuses the capability gates instead of failing or defaulting', () => {
  // The behaviour changed on purpose. A file that exists and cannot be parsed used to resolve to
  // DEFAULT_SETTINGS, which meant a torn write (a TerminateProcess during the save) or one stray
  // character silently reopened every switch the operator had turned off — and the next save
  // wrote those defaults to disk for good. "No file" is still a first run and still takes the
  // defaults; "a file I cannot read" is not the same statement.
  const file = settingsFile()
  writeFileSync(file, '{ this is not json')
  const resolved = new SettingsStore(file).get()

  assert.equal(resolved.credentials.allowRead, false, 'cookie reading is not granted by a corrupt file')
  assert.deepEqual(resolved.actions, { allowExecute: false, allowDownload: false, allowCredentialWrite: false })

  // Everything that is merely convenient keeps its default: refusing history or the browser
  // choice would punish the user for a corrupt file without protecting anything.
  assert.deepEqual(resolved.history, DEFAULT_SETTINGS.history)
  assert.deepEqual(resolved.ui, DEFAULT_SETTINGS.ui)
  assert.deepEqual(resolved.browser, DEFAULT_SETTINGS.browser)

  // And a file that is simply ABSENT — a first run — still gets the documented defaults.
  const fresh = new SettingsStore(join(mkdtempSync(join(tmpdir(), 'dsh-settings-new-')), 'settings.json')).get()
  assert.deepEqual(fresh, DEFAULT_SETTINGS)
})

test('the provider honours a settings switch flipped at runtime', async () => {
  let settings = { ...DEFAULT_SETTINGS, history: { ...DEFAULT_SETTINGS.history, enabled: true } }
  const history = join(mkdtempSync(join(tmpdir(), 'dsh-settings-hist-')), 'history.jsonl')
  const p = new ElectronBrowserProvider(makeHost(), {
    visitedHistory: new HistoryStore(history),
    execution: executionAuthorityForSettings(() => settings),
  })
  const sid = await p.open()

  await p.navigate(sid, { url: 'https://example.com/one' })
  assert.ok(await waitFor(() => readHistory(history).includes('/one')), 'recorded while enabled')

  settings = { ...settings, history: { ...settings.history, enabled: false } }
  await p.navigate(sid, { url: 'https://example.com/two' })
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(readHistory(history).includes('/two'), false, 'nothing recorded once switched off')
  assert.ok(readHistory(history).includes('/one'), 'earlier records were kept')
  await p.close(sid)
})

// A hand-edited settings file has to survive the editor. Notepad and PowerShell's
// `Set-Content -Encoding utf8` both write a leading BOM, and JSON.parse rejects it —
// so without a strip the document looked correct while every value in it was silently
// discarded and the plugin ran on defaults (including switches just turned off).
test('a settings file written with a UTF-8 BOM is still honoured', () => {
  const file = settingsFile()
  const document = { vision: { strategy: 'nonVisual' }, ui: { autoExpandOnce: false, virtualCursor: false } }
  writeFileSync(file, `\uFEFF${JSON.stringify(document)}`)
  const settings = new SettingsStore(file).get()
  assert.equal(settings.vision.strategy, 'nonVisual', 'the strategy survived the BOM')
  assert.equal(settings.ui.autoExpandOnce, false, 'so did the switches')
  assert.equal(settings.ui.virtualCursor, false)
  assert.equal(settings.history.enabled, DEFAULT_SETTINGS.history.enabled, 'unspecified fields keep defaults')
})


test('settings writes carry a schema envelope while legacy unversioned documents still read', () => {
  const file = settingsFile()
  const store = new SettingsStore(file)
  store.update({ ui: { quiet: true } })
  const written = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(written.schema, 'dsh.browser.settings/v1')
  assert.equal(written.ui.quiet, true)

  writeFileSync(file, JSON.stringify({ ui: { quiet: false }, credentials: { allowRead: true } }))
  const legacy = new SettingsStore(file).get()
  assert.equal(legacy.ui.quiet, false)
  assert.equal(legacy.credentials.allowRead, true)
})

test('an unknown future settings schema fails closed instead of being reinterpreted', () => {
  const file = settingsFile()
  writeFileSync(file, JSON.stringify({ schema: 'dsh.browser.settings/v99', credentials: { allowRead: true }, actions: { allowExecute: true } }))
  const settings = new SettingsStore(file).get()
  assert.equal(settings.credentials.allowRead, false)
  assert.equal(settings.actions.allowExecute, false)
  assert.equal(settings.actions.allowDownload, false)
})


test('an unsupported settings schema is never overwritten by a later settings edit', () => {
  const file = settingsFile()
  const original = JSON.stringify({ schema: 'dsh.browser.settings/v99', customFutureSection: { keep: true }, credentials: { allowRead: true } }, null, 2) + '\n'
  writeFileSync(file, original)
  assert.throws(() => new SettingsStore(file).update({ ui: { quiet: true } }), /schema is not supported|settings could not be saved/)
  assert.equal(readFileSync(file, 'utf8'), original)
})

test('managed disk cache targets persist within the signed byte switch range', () => {
  const store = new SettingsStore(settingsFile())
  store.update({ browser: { channel: 'edge', systemProfile: 'plugin', cacheLimitMB: 320 } })
  assert.equal(new SettingsStore(store.path()).get().browser.cacheLimitMB, 320)
  for (const invalid of [-1, 0, 1.5, 2048, '128']) {
    assert.equal(resolveSettings({ browser: { cacheLimitMB: invalid } }).browser.cacheLimitMB, undefined)
  }
})
