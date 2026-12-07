import { testTab, testScope, tabIn } from './canonical-fixtures.mjs'
// The two startup behaviours from #29, exercised against a browser that can be observed.
//
// The guards in startup-lifecycle.test.mjs assert the SHAPE of the code (adoption before launch,
// discovery before listing). They cannot tell whether adoption actually attaches a view to the
// page the browser already opened, or whether a surplus page is really closed. Both of those are
// the whole point of the fix, and both are invisible in the tool layer — a discarded page never
// appears in `list_tabs`, so nothing downstream would notice it was lost.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createFakeBrowser } from './fixtures/fake-cdp-browser.mjs'

/** A child-process stub the launcher returns; the host only reads exit codes off it. */
function fakeChild() {
  return { exitCode: null, signalCode: null, kill() {}, once() {}, on() {} }
}

/**
 * A host pointed at one fake browser, with the launch path wired to it.
 * @returns the host, plus what the launcher saw.
 */
async function hostFor(browser, { spawn = false } = {}) {
  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-lifecycle-'))
  const { SystemBrowserViewHost } = await import('../lib/browser-electron/system-browser.js')
  const launches = []
  const host = new SystemBrowserViewHost(
    { kind: 'chrome', path: 'fake-browser' },
    profileDir,
    [],
    undefined,
    () => {
      launches.push(Date.now())
      // The browser a launch would produce is this fake, which is already listening.
      writeFileSync(join(profileDir, 'DevToolsActivePort'), `${browser.port}\n`)
      return fakeChild()
    },
  )
  if (spawn) {
    // Only needed for the adoption test: it is the port file that points at the running browser.
    writeFileSync(join(profileDir, 'DevToolsActivePort'), `${browser.port}\n`)
  }
  return { host, profileDir, launches }
}

test('a view creates its own page without closing pre-existing pages', async () => {
  // Two blanks, which is what a real Chrome has by the time a client can talk to it.
  const browser = createFakeBrowser({ blanks: ['blank-kept', 'blank-surplus'] })
  await browser.listen()
  const { host, profileDir } = await hostFor(browser)
  const view = host.createView(testTab())
  try {
    const outcome = await view.sendCommand('Runtime.evaluate', { expression: '1' })
      .then(() => 'ok', error => String(error.message))
    assert.equal(outcome, 'ok', `the command must reach the browser (${outcome})`)

    // Discovery came first. Listing before turning it on can omit pages that existed before the
    // handshake — precisely the page this fix is about — which is how the first attempt at it
    // failed without saying anything.
    assert.equal(browser.listedBeforeDiscovery, 0, 'discovery was enabled before any listing')

    // The view is on a page the client made; pages the browser already had stay untouched.
    assert.equal(browser.created.length, 1, 'the agent receives its own page')
    assert.deepEqual(browser.attached, [browser.created[0]])
    assert.equal(browser.attached.includes('blank-kept'), false)
    assert.equal(browser.attached.includes('blank-surplus'), false)

    assert.deepEqual(browser.closed, [], 'initial allocation does not close other startup pages')
  } finally {
    host.dispose()
    await browser.kill()
    rmSync(profileDir, { recursive: true, force: true })
  }
})

test('with a single blank, nothing is closed or reused implicitly', async () => {
  // No surplus means no closing, but even a blank-looking pre-existing page is left alone:
  // its URL cannot prove it is not a popup or a document the user expects to keep.
  const browser = createFakeBrowser({ blanks: ['only-blank'] })
  await browser.listen()
  const { host, profileDir } = await hostFor(browser)
  const view = host.createView(testTab())
  try {
    await view.sendCommand('Runtime.evaluate', { expression: '1' })
    assert.equal(browser.created.length, 1, 'the agent receives its own page')
    assert.deepEqual(browser.attached, [browser.created[0]])
    assert.equal(browser.attached.includes('only-blank'), false, 'the pre-existing blank is untouched')
    assert.deepEqual(browser.closed, [], 'and nothing is closed')
  } finally {
    host.dispose()
    await browser.kill()
    rmSync(profileDir, { recursive: true, force: true })
  }
})

test('a browser left running by a previous DSH is adopted, and none is launched', async () => {
  const browser = createFakeBrowser({ browserName: 'Chrome/154.0.0.0' })
  await browser.listen()
  const { host, profileDir, launches } = await hostFor(browser, { spawn: true })
  const view = host.createView(testTab())
  try {
    const outcome = await view.sendCommand('Runtime.evaluate', { expression: '1' })
      .then(() => 'ok', error => String(error.message))
    assert.equal(outcome, 'ok', `the command must reach the adopted browser (${outcome})`)
    assert.equal(launches.length, 0,
      'nothing was launched — this is the whole fix: the running browser is used, not raced')
    assert.ok(browser.connections >= 1, 'and the running browser is the one that answered')
  } finally {
    host.dispose()
    await browser.kill()
    rmSync(profileDir, { recursive: true, force: true })
  }
})

test('an endpoint that is not a browser is refused, and a launch happens instead', async () => {
  // The safety half of adoption. A blank-looking port file with something behind it that does not
  // identify as a browser must not be adopted: the launch loop's original refusal to trust a
  // stale port exists for this, and adoption must not quietly undo it.
  const browser = createFakeBrowser({ browserName: 'not-a-browser/1.0' })
  await browser.listen()
  const { host, profileDir, launches } = await hostFor(browser, { spawn: true })
  const view = host.createView(testTab())
  try {
    await view.sendCommand('Runtime.evaluate', { expression: '1' }).catch(() => {})
    assert.ok(launches.length >= 1, 'the endpoint was refused and a launch was attempted')
  } finally {
    host.dispose()
    await browser.kill()
    rmSync(profileDir, { recursive: true, force: true })
  }
})
