import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const hostMain = readFileSync(new URL('../src/browser-electron/host-main.ts', import.meta.url), 'utf8')
const hostWindows = readFileSync(new URL('../src/browser-electron/host-windows.ts', import.meta.url), 'utf8')
const bridge = readFileSync(new URL('../desktop-bridge/plugin-browser-bridge.js', import.meta.url), 'utf8')

test('the self-hosted host delegates popup and recovery decisions to its stability runtime', () => {
  assert.match(hostMain, /setWindowOpenHandler\(details => stability\.handleWindowOpen\(details, stabilityContext\)\)/u)
  assert.match(hostMain, /stability\.attach\(view\.webContents/u)
  assert.match(hostMain, /app\.on\('certificate-error'/u)
  assert.match(hostMain, /setInteractiveCloseHandler/u)
  assert.match(hostWindows, /windowCloseHandler\?\.\(win, event\)/u)
  assert.match(hostWindows, /interactiveCloseHandler\?\.\(win, viewId\)/u)
})

test('bridge blocks native windows for existing and future webview guests', () => {
  const match = bridge.match(/const onGuestCreated = \(_event, contents\) => \{([\s\S]*?)\n  \}/)
  assert.ok(match)
  const configured = [], fallbacks = []
  const onGuestCreated = vm.runInNewContext(`(_event, contents) => {${match[1]}\n}`, {
    applySidebarGuestProxy(contents) { configured.push(contents) },
    attachProxyFallback(contents) { fallbacks.push(contents) },
    webviewAutofill: { attach() {} },
  })
  for (const type of ['webview', 'window']) {
    let handler
    const contents = { getType: () => type, setWindowOpenHandler(value) { handler = value } }
    onGuestCreated(undefined, contents)
    if (type === 'webview') {
      for (const url of ['https://example.test', 'about:blank', 'custom:login', '']) {
        assert.equal(handler({ url }).action, 'deny')
      }
    } else assert.equal(handler, undefined)
    assert.equal(configured.at(-1), contents)
    assert.equal(fallbacks.at(-1), contents)
  }
  assert.match(bridge, /application\.on\('web-contents-created', onGuestCreated\)/)
  assert.match(bridge, /for \(const contents of webContents\.getAllWebContents\(\)\) \{\s*onGuestCreated\(undefined, contents\)/)
})
