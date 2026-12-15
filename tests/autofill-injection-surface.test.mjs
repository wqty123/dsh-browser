import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')

test('the in-page autofill script is injected only into sidebar guests and built-in Electron views', () => {
  const guestRuntime = read('../src/host/guest-runtime.ts')
  assert.match(guestRuntime, /autofillInpageScript\(\{ transport: 'postmessage'/, 'proxied sidebar guest embeds the autofill runtime')
  const hostMain = read('../src/browser-electron/host-main.ts')
  assert.ok(hostMain.includes('autofill.attachView('), 'built-in Electron installs the script before navigation')
  const electronHost = read('../src/browser-electron/autofill-host.ts')
  assert.match(electronHost, /addScriptToEvaluateOnNewDocument/, 'the Electron autofill host ships the new-document script')
  assert.match(electronHost, /Runtime\.addBinding/, 'the Electron autofill host listens for the autofill binding')
  const bridge = read('../desktop-bridge/native-host-runtime.mjs')
  for (const method of ['DshBrowser.armAutofill', 'DshBrowser.pollAutofill', 'DshBrowser.disarmAutofill']) {
    assert.ok(bridge.includes(method), `native sidebar guests expose ${method}`)
  }
  const webviewAutofill = read('../desktop-bridge/webview-autofill.mjs')
  for (const required of ['Page.createIsolatedWorld', 'Runtime.addBinding', 'Network.requestWillBeSent', 'dsh-browser-autofill']) {
    assert.ok(webviewAutofill.includes(required), `Tauri webview guests use ${required}`)
  }
  // System Chrome / Edge never receive the dropdown: they ship their own password managers.
  for (const carrier of ['../src/browser-electron/extension-browser.ts', '../src/browser-electron/system-browser.ts', '../src/browser-electron/system-browser-lifecycle.ts']) {
    const body = read(carrier)
    assert.equal(body.includes('autofillInpageScript'), false, `${carrier} never injects the in-page autofill runtime`)
    assert.equal(body.includes('__dshBrowserAutofill'), false, `${carrier} never installs the autofill binding`)
  }
})

test('the sidebar chrome answers autofill messages for both guest kinds', () => {
  const presentation = read('../src/client/view/IframePresentation.ts')
  assert.ok(presentation.includes("data?.type === 'dsh.browser.guest.autofill'"), 'proxied guest messages reach the controller')
  assert.ok(presentation.includes('dsh.browser.guest.autofill.reply'), 'replies return into the guest document')
  const body = read('../src/client/view/BrowserBody.tsx')
  assert.ok(body.includes('DshBrowser.armAutofill'), 'native guests are armed')
  assert.ok(body.includes('DshBrowser.pollAutofill'), 'native guest autofill events are polled')
  assert.ok(body.includes('useNativeAutofill('), 'the native autofill controller runs')
  assert.ok(body.includes('useWebviewAutofill('), 'the Tauri webview autofill controller runs')
  assert.ok(body.includes('failures += 1'), 'a transient native command failure backs off instead of retiring the autofill pump')
  const webviewHook = read('../src/client/browser/webview-autofill.ts')
  assert.ok(webviewHook.includes('dsh.browser.webview-autofill'), 'webview autofill events reach the controller')
  assert.ok(webviewHook.includes('__dshBrowserWebviewAutofillOutbox'), 'webview autofill replies use the bridge-drained outbox')
  assert.ok(webviewHook.includes('__dshBrowserWebviewAutofillPages'), 'the panel advertises which webview guest listeners it owns')
})

test('the sidebar prompts cover save, update, and 2FA attach', () => {
  const body = read('../src/client/view/BrowserBody.tsx')
  for (const required of ['password.updatePrompt', 'OtpauthSetupBanner', 'otpauth.offerPrompt']) {
    assert.ok(body.includes(required), required)
  }
})

test('the electron toolbar carries the banner and the quick-fill key', () => {
  const windows = read('../src/browser-electron/host-windows.ts')
  for (const required of ['credential-banner', 'credential-fill']) {
    assert.ok(windows.includes(required), required)
  }
  const page = read('../src/browser-electron/toolbar-page.ts')
  for (const required of ['credential-banner', 'fillkey', 'bannerok']) {
    assert.ok(page.includes(required), required)
  }
})

test('credential decisions are keyed by the proxy-verified document identity, never the guest-reported URL', () => {
  const presentation = read('../src/client/view/IframePresentation.ts')
  // Both credential surfaces (capture prompts and autofill reads/fills) must consume only the
  // server-verified URL. The guest-reported observedUrl remains for display and history only.
  const autofillBranch = presentation.split('private async handleAutofillPortMessage')[1]?.split('/** Chrome-owned confirmation')[0] ?? ''
  assert.ok(autofillBranch.includes('this.verifiedUrl'), 'autofill is keyed by the verified document URL')
  assert.ok(!autofillBranch.includes('this.observedUrl'), 'autofill never trusts the guest-reported URL')
  const captureBranch = presentation.split('dsh.browser.guest.credentials.candidate')[1]?.split('return')[0] ?? ''
  assert.ok(captureBranch.includes('this.verifiedUrl'), 'capture is keyed by the verified document URL')
  assert.ok(!captureBranch.includes('this.observedUrl'), 'capture never trusts the guest-reported URL')
  assert.ok(presentation.includes('GUEST_DOCUMENT_ROUTE'), 'the chrome verifies identities against the proxy registry')
})

test('the proxy mints document identities only for genuine navigation loads', () => {
  const route = read('../src/host/guest-route.ts')
  assert.match(route, /sec-fetch-mode'\] === 'navigate'[\s\S]{0,200}registerGuestDocument\(target\.href\)/,
    'minting requires browser-controlled navigation fetch metadata')
  const runtime = read('../src/host/guest-runtime.ts')
  assert.match(runtime, /different origin/, 'pushState cannot rewrite the document onto another origin')
})
