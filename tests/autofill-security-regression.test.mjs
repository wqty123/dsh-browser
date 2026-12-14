import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')

test('electron autofill uses an isolated world for binding, installation, evaluation, and replies', () => {
  const host = read('../src/browser-electron/autofill-host.ts')
  assert.match(host, /Runtime\.addBinding', \{ name: '__dshBrowserAutofill', executionContextName: AUTOFILL_WORLD \}/)
  assert.match(host, /Page\.addScriptToEvaluateOnNewDocument', \{ source: install\.source, worldName: AUTOFILL_WORLD \}/)
  assert.ok(host.includes('Page.createIsolatedWorld'), 'the current document gets an explicit isolated world')
  assert.ok(host.includes('contextId'), 'replies are evaluated in the isolated context')
  assert.match(host, /if \(contextId === undefined\) return/, 'plaintext is never delivered into the main world')
  assert.match(host, /payload\.userGesture !== true \|\| !this\.consumeUserGesture/, 'fill requires the in-page trusted-gesture proof and chrome-observed input')
})

test('electron autofill tokens rotate at every ordered main-frame CDP commit and user input is tracked', () => {
  const main = read('../src/browser-electron/host-main.ts')
  assert.match(main, /method === 'Page\.frameNavigated'[\s\S]{0,300}autofill\.rotateView/)
  assert.doesNotMatch(main, /did-navigate', \(\) => \{\s*autofill\.rotateView/, 'out-of-band Electron navigation events must not invalidate pre-commit binding calls')
  assert.ok(main.includes("input-event") && main.includes('autofill.noteUserGesture(viewId)'))
  assert.ok(main.includes("before-input-event"))
  const host = read('../src/browser-electron/autofill-host.ts')
  assert.match(host, /this\.tokens\.set\(viewId, randomUUID\(\)\)/)
  assert.ok(host.includes('Page.removeScriptToEvaluateOnNewDocument'), 'rotation replaces rather than accumulates document scripts')
})

test('native sidebar autofill and credential capture stay out of the page main world', () => {
  const runtime = read('../desktop-bridge/native-host-runtime.mjs')
  assert.ok(runtime.includes('executionContextName: AUTOFILL_WORLD'), 'bindings are isolated-world scoped')
  assert.ok(runtime.includes('worldName: AUTOFILL_WORLD'), 'new-document scripts are isolated-world scoped')
  assert.ok(runtime.includes('Page.createIsolatedWorld'), 'the current document gets an explicit isolated world')
  assert.match(runtime, /Number\(params\.executionContextId\) !== native\.autofillContextId/, 'main-world binding events are rejected')
  assert.match(runtime, /payload\.userGesture !== true[\s\S]{0,180}AUTOFILL_GESTURE_WINDOW_MS/, 'fill requires a recent chrome-observed gesture')
  assert.doesNotMatch(runtime, /Runtime\.evaluate", \{ expression: (?:autofill\.source|source), returnByValue: true \}\)/, 'native scripts are never evaluated without a context id')
})

test('native sidebar tokens are random and rotate by origin', () => {
  const body = read('../src/client/view/BrowserBody.tsx')
  assert.equal(body.includes('native-autofill:'), false, 'no predictable page-id token remains')
  assert.ok(body.includes('crypto.getRandomValues'), 'tokens are cryptographically random')
  assert.ok(body.includes('originKey') && body.includes('[owner, pageId, originKey]'), 'cross-origin navigation re-arms with a fresh token')
  assert.match(body, /Runtime\.evaluate', \{ expression, returnByValue: true, contextId \}/)
})

test('proxied autofill uses exact embedder origin, a transferred port, and chrome confirmation before plaintext', () => {
  const inpage = read('../desktop-bridge/autofill-inpage-source.mjs')
  assert.match(inpage, /postMessage\(Object\.assign\(\{ type: CHANNEL_TYPE \}, extrasFn\(\), \{ token: TOKEN \}\), targetOrigin, \[channel\.port2\]\)/)
  assert.ok(inpage.includes('postToHost(out)'), 'autofill traffic uses the transferred port rather than observable window messages')
  assert.ok(inpage.includes('MessagePort.prototype.postMessage'), 'the runtime captures the port method before page scripts can monkeypatch it')
  assert.doesNotMatch(inpage, /postMessage\(Object\.assign\(\{ type: TYPE \}, out\), '\*'\)/)
  assert.ok(inpage.includes('userGesture: true'), 'the in-page fill message carries trusted-selection proof')
  assert.ok(inpage.includes('event.isTrusted === false'), 'synthetic row and keyboard events are rejected')
  const presentation = read('../src/client/view/IframePresentation.ts')
  assert.ok(presentation.includes('confirmFillRequest'), 'proxied plaintext requires a chrome-owned confirmation')
  assert.ok(presentation.includes('data-dsh-autofill-confirmation'), 'the confirmation lives outside the guest document')
  assert.ok(presentation.includes('handleAutofillPortMessage'), 'the host accepts autofill only through the transferred port')
  assert.match(presentation, /if \(data\?\.type === 'dsh\.browser\.guest\.autofill'\) return/, 'forgeable legacy window messages are ignored')
  const bootstrap = presentation.split("data?.type === 'dsh.browser.guest.autofill.channel'")[1]?.split('return')[0] ?? ''
  assert.equal(bootstrap.includes('data.documentId === this.documentId'), false, 'a newly booted document may stage its port before the navigation handshake')
  assert.match(bootstrap, /data\.documentId !== this\.documentId/, 'the active document cannot replace its verified port')
  assert.match(bootstrap, /data\.documentId !== this\.pendingAutofillPortDocument/, 'the pending bootstrap for a document cannot replace itself')
  assert.match(bootstrap, /this\.noteAutofillBootstrapDocument\(data\.documentId\)/, 'the first bootstrap for a document cannot be replaced by page scripts')
  assert.ok(presentation.includes('autofillBootstrapDocuments.has'), 'a document identity accepts only its first transferred port')
  assert.match(presentation, /this\.autofillPort\?\.close\(\)\s*\n\s*this\.autofillPort = port/, 'activating a navigation candidate closes the previous document port')
})

test('browser-observed network bodies reach isolated credential capture without main-world hooks', () => {
  const host = read('../src/browser-electron/autofill-host.ts')
  assert.ok(host.includes('Network.getRequestPostData'), 'Electron retrieves post bodies through CDP when needed')
  assert.match(host, /kind: 'network', token, method: requestMethod/, 'Electron forwards network evidence into the isolated world')
  const runtime = read('../desktop-bridge/native-host-runtime.mjs')
  assert.ok(runtime.includes('Network.enable'), 'native capture enables browser-side network observation')
  assert.ok(runtime.includes('Network.getRequestPostData'), 'native capture retrieves post bodies through CDP when needed')
  assert.ok(runtime.includes('__dshCredentialCaptureNetwork'), 'native capture exposes the network evidence hook only inside the isolated world')
  const inpage = read('../desktop-bridge/autofill-inpage-source.mjs')
  assert.ok(inpage.includes("data.kind === 'network'"), 'the autofill runtime consumes host-observed network evidence')
  assert.ok(inpage.includes('multipart\\\\/form-data'), 'browser-observed multipart bodies are parsed for confirmation')
  assert.doesNotMatch(inpage, /current\.confident \|\| bodyConfirms/, 'a confident click does not turn an unrelated POST into a credential capture')
  assert.doesNotMatch(runtime, /if \(current\.confident\)/, 'native capture also requires the submitted body to contain the credential')
})
