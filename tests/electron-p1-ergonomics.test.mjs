import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { upsertDownloadToast } from '../lib/browser-electron/download-toast.js'

test('download toast state machine tracks progress, completion and interruption', () => {
  let rows = []
  rows = upsertDownloadToast(rows, { id: 'a', filename: 'report.pdf', state: 'progressing', received: 20, total: 100 })
  assert.equal(rows[0].state, 'progressing')
  rows = upsertDownloadToast(rows, { id: 'a', filename: 'report.pdf', state: 'completed', received: 100, total: 100, path: '/tmp/report.pdf' })
  assert.equal(rows.length, 1, 'completion replaces the in-progress row')
  assert.equal(rows[0].path, '/tmp/report.pdf')
  rows = upsertDownloadToast(rows, { id: 'b', filename: 'broken.bin', state: 'interrupted', received: 3, total: 10 })
  assert.equal(rows[0].id, 'b', 'the newest terminal download is the visible row')
})

test('the built-in Electron host primes the renderer before every CDP command', () => {
  const source = readFileSync(new URL('../src/browser-electron/host-main.ts', import.meta.url), 'utf8')
  const attach = source.indexOf('debugger.attach(CDP_VERSION)')
  const prime = source.indexOf('await primeRenderer(view)', attach)
  const guard = source.indexOf('sendCommand(guard.method', attach)
  const network = source.indexOf("sendCommand('Network.enable'", attach)
  assert.ok(attach > 0 && prime > attach, 'createView must prime the renderer after attaching the debugger')
  assert.equal(source.slice(attach, prime).includes('sendCommand('), false, 'a pre-prime debugger command can wedge createView')
  assert.ok(guard > prime, 'the webdriver guard must not queue ahead of renderer priming')
  assert.ok(network > guard, 'Network.enable must follow the renderer prime and guard registration')
})

test('the built-in Electron host installs the macOS edit menu and download listener', () => {
  const source = readFileSync(new URL('../src/browser-electron/host-main.ts', import.meta.url), 'utf8')
    + readFileSync(new URL('../src/browser-electron/host-downloads.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('Menu.setApplicationMenu'), 'macOS shortcut roles must be installed')
  for (const role of ["role: 'undo'", "role: 'redo'", "role: 'cut'", "role: 'copy'", "role: 'paste'", "role: 'selectAll'"]) {
    assert.ok(source.includes(role), `missing edit role ${role}`)
  }
  assert.ok(source.includes("session.defaultSession.on('will-download'"), 'downloads must feed the toast')
  assert.ok(source.includes('new SettingsStore'), 'autocomplete history must use the configured retention file')
  assert.ok(source.includes('toolbarHistoryStore.updateLimits'), 'autocomplete history must apply maxEntries/maxAgeDays')
  assert.ok(source.includes('invalidateToolbarHistoryCache'), 'autocomplete history must refresh after newly recorded visits')
  assert.ok(source.includes('basename(settingsPath())'), 'retention edits must refresh open autocomplete toolbars')
  const windowsSource = readFileSync(new URL('../src/browser-electron/host-windows.ts', import.meta.url), 'utf8')
  assert.ok(windowsSource.includes("before-input-event"), 'Ctrl/Cmd+L must be intercepted even while a page has focus')
  assert.ok(windowsSource.includes('focus-address'), 'the shortcut must focus and select the address field')
  assert.ok(windowsSource.includes('webContentsView.webContents.stop()'), 'stop must interrupt the visible view directly in the host')
})
