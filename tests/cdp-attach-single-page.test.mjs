// Attaching to the human's own browser (DSH_BROWSER_ATTACH_PORT): with exactly one page of theirs
// open, the first view drives that page instead of opening an agent tab next to it. Zero or several
// candidates keep the usual blank-or-create path, and browser-internal pages never count.
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SystemBrowserViewHost } from '../lib/browser-electron/system-browser.js'
import { createFakeBrowser } from './fixtures/fake-cdp-browser.mjs'
import { testTab } from './canonical-fixtures.mjs'

beforeEach(t => {
  const port = process.env.DSH_BROWSER_ATTACH_PORT
  t.after(() => {
    if (port === undefined) delete process.env.DSH_BROWSER_ATTACH_PORT
    else process.env.DSH_BROWSER_ATTACH_PORT = port
  })
})

const INTERNAL = [
  { targetId: 'devtools', url: 'devtools://devtools/bundled/devtools_app.html' },
  { targetId: 'extension', url: 'chrome-extension://abcdefghijklmnop/popup.html' },
  { targetId: 'settings', url: 'chrome://settings/' },
  { targetId: 'edge-page', url: 'edge://newtab/' },
  { targetId: 'worker', type: 'service_worker', url: 'https://worker.example/sw.js' },
]

async function attach(t, pages, { blanks, explicit = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-attach-single-page-'))
  const browser = createFakeBrowser({ browserName: 'Chrome/156.0.0.0', pages, blanks })
  await browser.listen()
  if (explicit) process.env.DSH_BROWSER_ATTACH_PORT = String(browser.port)
  else {
    delete process.env.DSH_BROWSER_ATTACH_PORT
    writeFileSync(join(dir, 'DevToolsActivePort'), `${browser.port}\n`)
  }
  const host = new SystemBrowserViewHost({ kind: 'chrome', path: 'unused' }, dir, [], undefined, () => { throw new Error('unexpected launch') })
  t.after(async () => {
    host.dispose()
    await browser.kill()
    rmSync(dir, { recursive: true, force: true })
  })
  const open = async () => {
    const view = host.createView(testTab())
    await view.sendCommand('Runtime.evaluate', { expression: '1' })
    return view
  }
  return { browser, host, open }
}

test('one user page in an attached browser is driven instead of opening a tab', async t => {
  const { browser, host, open } = await attach(t, [{ targetId: 'user-page', url: 'https://example.com/' }])
  const view = await open()
  assert.deepEqual(browser.attached, ['user-page'])
  assert.deepEqual(browser.created, [])
  await assert.rejects(host.closePage(view.id), /detach-only/, 'the human\'s page is never closed by the agent')
  await host.releasePage()
  assert.deepEqual(browser.closed, [])
})

test('the single user page is preferred over a blank and over internal pages', async t => {
  const { browser, open } = await attach(t, [...INTERNAL, { targetId: 'user-page', url: 'https://example.com/a' }], { blanks: ['blank'] })
  await open()
  assert.deepEqual(browser.attached, ['user-page'])
  assert.deepEqual(browser.created, [])
})

test('zero user pages keep the blank-or-create path', async t => {
  const blank = await attach(t, INTERNAL, { blanks: ['blank'] })
  await blank.open()
  assert.deepEqual(blank.browser.attached, ['blank'], 'an about:blank is adopted, not counted as the user page')

  const none = await attach(t, INTERNAL)
  await none.open()
  assert.equal(none.browser.created.length, 1, 'internal pages are never driven; a page is opened')
  assert.deepEqual(none.browser.attached, none.browser.created)
})

test('several user pages require an explicit choice and are left alone', async t => {
  const { browser, open } = await attach(t, [
    { targetId: 'first', url: 'https://example.com/' },
    { targetId: 'second', url: 'https://example.org/' },
  ])
  await open()
  assert.equal(browser.created.length, 1)
  assert.deepEqual(browser.attached, browser.created)
})

test('a second view does not share the user page the first one claimed', async t => {
  const { browser, open } = await attach(t, [{ targetId: 'user-page', url: 'https://example.com/' }])
  await open()
  await open()
  assert.equal(browser.created.length, 1)
  assert.deepEqual(browser.attached, ['user-page', browser.created[0]])
})

test('a plugin-profile browser adopted after restart does not take over user pages', async t => {
  const { browser, open } = await attach(t, [{ targetId: 'left-open', url: 'https://example.com/' }], { explicit: false })
  await open()
  assert.equal(browser.created.length, 1)
  assert.deepEqual(browser.attached, browser.created)
})

test('a requested new tab opens a page instead of taking the user page', async t => {
  const { browser, host } = await attach(t, [{ targetId: 'user-page', url: 'https://example.com/' }])
  const sessionTab = host.createView(testTab())
  const requested = host.createView(testTab())
  await requested.sendCommand('Runtime.evaluate', { expression: '1' })
  assert.equal(browser.created.length, 1)
  assert.deepEqual(browser.attached, browser.created, 'the new tab is an agent page')
  await sessionTab.sendCommand('Runtime.evaluate', { expression: '1' })
  assert.equal(browser.created.length, 2, 'the decision is made once per connection')
  assert.ok(!browser.attached.includes('user-page'))
})

test('a view rebuilt after its connection drops does not take over the remaining user page', async t => {
  const { browser, host, open } = await attach(t, [{ targetId: 'user-page', url: 'https://example.com/' }])
  const view = await open()
  assert.deepEqual(browser.attached, ['user-page'])
  browser.dropConnections()
  for (let attempt = 0; attempt < 50 && host.connectionStatus().connected; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await view.sendCommand('Runtime.evaluate', { expression: '1' })
  assert.equal(browser.created.length, 1)
  assert.deepEqual(browser.attached, ['user-page', browser.created[0]])
})
