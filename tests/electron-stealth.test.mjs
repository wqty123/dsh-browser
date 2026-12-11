// Built-in Electron stealth parity (issue #416): the built-in carrier must present the same
// low-friction anti-automation baseline the system-Chrome carrier already gets from its launch
// arguments — AutomationControlled off, no `Electron/<version>` token in the User-Agent, and
// `navigator.webdriver` never exposed as true.
//
// The wiring lives in `host-main.ts`, which only runs inside Electron, so these tests pin the
// pure pieces directly and the wiring by reading the host source: a regression that drops the
// switch, the UA cleanup, or the guard registration is otherwise invisible to every test that
// never launches the built-in carrier.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'

import { cleanUserAgent, webdriverGuardCommand, WEBDRIVER_GUARD_SOURCE } from '../lib/browser-electron/stealth.js'

const HOST_MAIN_SOURCE = readFileSync(new URL('../src/browser-electron/host-main.ts', import.meta.url), 'utf8')

test('cleanUserAgent strips the Electron token and nothing else', () => {
  const electron = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Electron/33.2.0 Safari/537.36'
  assert.equal(
    cleanUserAgent(electron),
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36')
  assert.ok(!cleanUserAgent(electron).includes('Electron/'))
  // An already-clean UA passes through untouched — the cleanup is idempotent.
  const plain = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36'
  assert.equal(cleanUserAgent(plain), plain)
  assert.equal(cleanUserAgent(cleanUserAgent(electron)), cleanUserAgent(electron))
})

test('the webdriver guard parses and registers through Page.addScriptToEvaluateOnNewDocument', () => {
  new Script(WEBDRIVER_GUARD_SOURCE)
  const command = webdriverGuardCommand()
  assert.equal(command.method, 'Page.addScriptToEvaluateOnNewDocument')
  assert.equal(command.params.source, WEBDRIVER_GUARD_SOURCE)
  // The guard hides the marker; it must not spoof anything beyond it.
  assert.match(WEBDRIVER_GUARD_SOURCE, /webdriver/u)
  assert.doesNotMatch(WEBDRIVER_GUARD_SOURCE, /userAgent|plugins|languages/u)
})

test('the guard actually flips a true webdriver marker to false', () => {
  const sandbox = {
    navigator: {},
    Navigator: function Navigator() {},
  }
  Object.defineProperty(sandbox.Navigator.prototype, 'webdriver', { get: () => true, configurable: true })
  Object.setPrototypeOf(sandbox.navigator, sandbox.Navigator.prototype)
  new Script(WEBDRIVER_GUARD_SOURCE).runInNewContext(sandbox)
  assert.equal(sandbox.navigator.webdriver, false)
})

test('the guard leaves an already-clean navigator untouched', () => {
  const sandbox = {
    navigator: {},
    Navigator: function Navigator() {},
  }
  Object.defineProperty(sandbox.Navigator.prototype, 'webdriver', { get: () => false, configurable: true })
  const before = Object.getOwnPropertyDescriptor(sandbox.Navigator.prototype, 'webdriver')
  Object.setPrototypeOf(sandbox.navigator, sandbox.Navigator.prototype)
  new Script(WEBDRIVER_GUARD_SOURCE).runInNewContext(sandbox)
  const after = Object.getOwnPropertyDescriptor(sandbox.Navigator.prototype, 'webdriver')
  assert.equal(after.get, before.get)
})

test('host-main wires the parity pieces before any page can load', () => {
  // The command-line switch is appended at module scope, beside the occlusion switch —
  // inside `whenReady` it would reach Chromium after the first renderers already started.
  assert.match(HOST_MAIN_SOURCE, /appendSwitch\(AUTOMATION_CONTROLLED_SWITCH, AUTOMATION_CONTROLLED_VALUE\)/u)
  // The UA cleanup runs on the shared session before the first view exists.
  assert.match(HOST_MAIN_SOURCE, /setUserAgent\(cleanUserAgent\(/u)
  // The guard registers through the view's own debugger right after attach, before any navigation.
  const attach = HOST_MAIN_SOURCE.indexOf('debugger.attach(CDP_VERSION)')
  const guard = HOST_MAIN_SOURCE.indexOf('webdriverGuardCommand()')
  assert.ok(attach > 0 && guard > attach, 'guard registration must follow the debugger attach in createView')
})
