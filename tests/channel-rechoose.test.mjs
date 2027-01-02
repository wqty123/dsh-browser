import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveSettings } from '../lib/host/settings-store.js'
import { carrierHarness, Sidebar } from './carrier-harness.mjs'
import { provisionSnapshot, resetProvisionStateForTest } from '../lib/browser-electron/electron-provision.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { testScope } from './canonical-fixtures.mjs'

test('a mistyped channel is reported and coerced to the sidebar-only default', () => {
  const complaints = []
  const resolved = resolveSettings({ browser: { channel: 'edgeee' } }, message => complaints.push(message))
  assert.equal(resolved.browser.channel, 'sidebar')
  assert.equal(complaints.length, 1)
  assert.match(complaints[0], /edgeee/)
  assert.match(complaints[0], /chrome, edge, electron, auto, bundled, sidebar/)
})

test('a channel that is absent is the ordinary case, not a mistake', () => {
  const complaints = []
  assert.equal(resolveSettings({ browser: {} }, message => complaints.push(message)).browser.channel, 'sidebar')
  assert.equal(resolveSettings({}, message => complaints.push(message)).browser.channel, 'sidebar')
  assert.deepEqual(complaints, [])
})

test('a valid channel says nothing at all', () => {
  const complaints = []
  assert.equal(resolveSettings({ browser: { channel: 'edge' } }, message => complaints.push(message)).browser.channel, 'edge')
  assert.equal(resolveSettings({ browser: { channel: 'electron' } }, message => complaints.push(message)).browser.channel, 'electron')
  assert.deepEqual(complaints, [])
})

test('settings changes rechoose the carrier and release the previous selection', async t => {
  const h = carrierHarness(t)
  const initial = h.current
  assert.equal((await h.choose('chrome', 'plugin')).carrierRechosen, true)
  const chrome = h.current
  assert.notEqual(chrome, initial)
  assert.equal(initial.available(), false)
  assert.equal((await h.choose('electron')).carrierRechosen, true)
  const standalone = h.current
  assert.equal(standalone.constructor.name, 'RemoteElectronViewHost')
  assert.equal(chrome.available(), false)
  assert.equal((await h.choose('sidebar')).carrierRechosen, true)
  assert.equal(standalone.available(), false)
  assert.equal(h.current.constructor.name, 'SidebarOnlyHost')
})

test('selecting standalone electron starts the one-time runtime preparation', async t => {
  const oldSkip = process.env.ELECTRON_SKIP_BINARY_DOWNLOAD
  process.env.ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
  resetProvisionStateForTest()
  t.after(() => {
    if (oldSkip === undefined) delete process.env.ELECTRON_SKIP_BINARY_DOWNLOAD
    else process.env.ELECTRON_SKIP_BINARY_DOWNLOAD = oldSkip
    resetProvisionStateForTest()
  })
  const h = carrierHarness(t)
  assert.equal(provisionSnapshot().state, 'idle')
  await h.choose('electron')
  assert.equal(h.current.constructor.name, 'RemoteElectronViewHost')
  assert.notEqual(provisionSnapshot().state, 'idle')
})

test('a settings response distinguishes a changed channel from an unchanged one', async t => {
  const h = carrierHarness(t)
  assert.equal((await h.choose('sidebar')).carrierRechosen, undefined)
  assert.equal(h.registered.length, 1)
  assert.equal((await h.choose('auto')).carrierRechosen, true)
  assert.equal(h.current.constructor.name, 'SidebarOnlyHost')
})

test('explicit browser modes outrank a composition sidebar and can switch back without disposing it', async t => {
  const supplied = new Sidebar()
  const h = carrierHarness(t, { viewHost: supplied })
  assert.equal(h.current, supplied)
  await h.choose('edge')
  assert.equal(h.current.constructor.name, 'PreferredBrowserViewHost')
  assert.equal(supplied.disposed, false)
  await h.choose('sidebar')
  assert.equal(h.current, supplied)
  await h.choose('chrome', 'plugin')
  assert.equal(h.current.constructor.name, 'SystemBrowserViewHost')
  assert.equal(supplied.disposed, false)
})

test('personal-profile mode installs the extension-only host and never constructs a managed profile', async t => {
  const h = carrierHarness(t)
  await h.choose('chrome')
  assert.equal(h.current.constructor.name, 'PreferredBrowserViewHost')
  assert.equal('fallback' in h.current, false, 'the personal-profile host carries no managed-profile fallback')
  const personal = h.current
  await assert.rejects(personal.prepare(testScope('offline')), { code: 'BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE' })
  assert.equal(existsSync(join(process.env.DSH_HOME, 'dsh-builtin-browser-host', 'chrome-profile')), false)
  await h.choose('chrome', 'plugin')
  assert.equal(h.current.constructor.name, 'SystemBrowserViewHost')
  assert.equal(personal.disposed, true, 'switching to the separate-profile mode releases the extension-only host')
})

test('an installed-browser carrier reads the live quiet setting instead of forcing quiet forever', async t => {
  const h = carrierHarness(t)
  await h.choose('chrome', 'plugin')
  assert.equal(h.current.constructor.name, 'SystemBrowserViewHost')
  const managed = h.current
  assert.equal(managed.isQuiet(), false, 'the default shares windows with the person')
  h.patchSettings({ ui: { quiet: true } })
  assert.equal(managed.isQuiet(), true, 'quiet mode parks/backgrounds presentation')
  h.patchSettings({ ui: { quiet: false } })
  assert.equal(managed.isQuiet(), false, 'turning quiet off is visible to the same carrier without a restart')
})
