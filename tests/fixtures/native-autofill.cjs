/** Real-Electron native WebContentsView autofill harness: isolated-world capture, poll relay, profile write, and dropdown render. */
const { app, BrowserWindow, ipcMain } = require('electron')
const http = require('node:http')
const { writeFileSync, readFileSync, mkdtempSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const assert = require('node:assert/strict')
const { DesktopBrowserGuests, DesktopNativeViews } = require('../../desktop-bridge/native-host-runtime.mjs')
const { embeddedSource } = require('../../desktop-bridge/autofill-inpage-source.mjs')

const result = { ok: false }
const timeline = []
let observedNative
let nextProfileId = 1
const profiles = []

function writeProfiles(file) {
  writeFileSync(file, JSON.stringify(profiles, null, 2))
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => resolve(body))
    request.on('error', reject)
  })
}

const shellScript = String.raw`
  const call = async input => {
    const answer = await window.nativeHarness.request(input)
    if (answer === null || typeof answer !== 'object' || answer.ok !== true) throw new Error(answer && answer.code || 'BROWSER_NATIVE_SURFACE_UNAVAILABLE')
    return answer.result
  }
  const deliver = async (lease, token, contextId, message) => {
    const expression = 'window.__dshAutofillDeliver && window.__dshAutofillDeliver(' + JSON.stringify(JSON.stringify({ ...message, token })) + ')'
    await call({ op: 'command', lease, method: 'Runtime.evaluate', params: { expression, returnByValue: true, contextId } })
  }
  const profileWrite = async (method, body) => {
    await fetch('/dsh-builtin-browser/autofill-profile', {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  const listProfile = async kind => {
    const response = await fetch('/dsh-builtin-browser/autofill-profile?kind=' + encodeURIComponent(kind))
    return response.ok ? await response.json() : []
  }
  const handle = async (lease, token, message) => {
    if (message === null || typeof message !== 'object') return
    if (message.kind === 'profile-record' && Array.isArray(message.entries)) {
      await profileWrite('POST', { entries: message.entries })
      return
    }
    if (message.kind === 'query' && message.context === 'profile' && typeof message.profileKind === 'string' && typeof message.requestId === 'number') {
      const rows = await listProfile(message.profileKind)
      await deliver(lease, token, message.contextId, {
        kind: 'profile',
        requestId: message.requestId,
        entries: rows.map(row => ({ id: row.id, value: row.value })),
      })
    }
  }
  window.runNativeHarness = async formUrl => {
    const owner = 'fixture-owner'
    const scope = 'dsh-tab:v1:' + encodeURIComponent(JSON.stringify([owner, 'sidebar', 'autofill']))
    const admission = await call({ op: 'enter', owner })
    const slot = await call({ op: 'register', admission, scope })
    await call({ op: 'update', slot, placement: { x: 20, y: 20, width: 760, height: 520, visible: true, background: false } })
    const reservation = await call({ op: 'acquire', scope, workspace: 'fixture-workspace' })
    const lease = reservation.lease
    await call({ op: 'attach', lease, slot })
    const token = crypto.randomUUID().replaceAll('-', '')
    const source = await window.nativeHarness.source(token)
    await call({ op: 'command', lease, method: 'DshBrowser.armAutofill', params: { source, token, maxWaitMs: 600000 } })
    const polling = (async () => {
      let failures = 0
      for (;;) {
        try {
          if (window.injectPollFailure === true) {
            window.injectPollFailure = false
            throw new Error('BROWSER_DOCUMENT_UNACKNOWLEDGED')
          }
          const answer = await call({ op: 'command', lease, method: 'DshBrowser.pollAutofill', params: {} })
          for (const message of Array.isArray(answer.events) ? answer.events : []) await handle(lease, token, message).catch(() => {})
          failures = 0
          await new Promise(resolve => setTimeout(resolve, 100))
        } catch (error) {
          // Submit-time navigation briefly rejects native commands before the next document
          // acknowledges itself. Production backs off and keeps the pump alive; this harness
          // must exercise that behavior instead of retiring with the first Windows race.
          if (window.firstPollError === undefined) window.firstPollError = String(error && error.message ? error.message : error)
          failures += 1
          await new Promise(resolve => setTimeout(resolve, Math.min(1000, 100 * failures)))
        }
      }
    })()
    polling.catch(() => {})
    await call({ op: 'command', lease, method: 'Page.navigate', params: { url: formUrl } })
    window.nativeHarnessState = { lease, token }
    return { lease, token }
  }
`

const shellHtml = `<!doctype html><html><body><div id="shell">fixture shell</div><script>${shellScript}</script></body></html>`

const formHtml = origin => `<!doctype html><html><body>
<form method="post" action="${origin}/post">
<input id="name" name="custname" autocomplete="name">
<input id="tel" name="custtel" autocomplete="tel">
<input id="email" name="custemail" autocomplete="email">
<button id="submit" type="submit">Save</button>
</form>
</body></html>`

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

async function waitFor(check, label) {
  const deadline = Date.now() + 15_000
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) { lastError = error }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  if (lastError !== undefined) throw lastError
  throw new Error(`Timed out waiting for ${label}`)
}

async function run() {
  const userData = mkdtempSync(join(tmpdir(), 'dsh-native-autofill-'))
  app.setPath('userData', userData)
  app.disableHardwareAcceleration()
  const profileFile = join(userData, 'autofill-profile.json')
  writeProfiles(profileFile)
  await app.whenReady()

  const counts = { profileGet: 0, profilePost: 0 }
  const server = http.createServer(async (request, response) => {
    const url = new URL(String(request.url), 'http://127.0.0.1')
    const origin = `http://127.0.0.1:${String(server.address().port)}`
    if (url.pathname === '/shell') {
      response.end(shellHtml)
      return
    }
    if (url.pathname === '/form') {
      response.end(formHtml(origin))
      return
    }
    if (url.pathname === '/post' && request.method === 'POST') {
      await readBody(request)
      response.end('<html><body>submitted</body></html>')
      return
    }
    if (url.pathname === '/dsh-builtin-browser/autofill-profile') {
      if (request.method === 'GET') {
        counts.profileGet += 1
        const kind = url.searchParams.get('kind')
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify(profiles.filter(row => row.kind === kind)))
        return
      }
      if (request.method === 'POST') {
        counts.profilePost += 1
        const body = JSON.parse(await readBody(request))
        assert.equal(Array.isArray(body.entries), true)
        for (const entry of body.entries) {
          if (entry === null || typeof entry !== 'object' || typeof entry.kind !== 'string' || typeof entry.value !== 'string' || entry.value === '') continue
          profiles.push({ id: `profile-${nextProfileId++}`, kind: entry.kind, value: entry.value })
        }
        profiles.splice(30)
        writeProfiles(profileFile)
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ ok: true, entries: profiles }))
        return
      }
    }
    response.statusCode = 404
    response.end('missing')
  })
  const port = await listen(server)
  const origin = `http://127.0.0.1:${String(port)}`

  const preload = join(userData, 'preload.cjs')
  writeFileSync(preload, `
    const { contextBridge, ipcRenderer } = require('electron')
    contextBridge.exposeInMainWorld('nativeHarness', {
      request: input => ipcRenderer.invoke('native-harness', input),
      source: token => ipcRenderer.invoke('native-autofill-source', token),
    })
  `)
  const shellWindow = new BrowserWindow({
    show: true,
    width: 900,
    height: 650,
    webPreferences: { preload, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false },
  })
  const guests = new DesktopBrowserGuests(() => undefined, userData)
  const nativeViews = new DesktopNativeViews(() => shellWindow, guests)
  ipcMain.handle('native-harness', async (event, input) => {
    if (event.sender !== shellWindow.webContents) return { ok: false, code: 'BROWSER_OWNER_UNKNOWN' }
    return nativeViews.request(event.sender, input)
  })
  ipcMain.handle('native-autofill-source', async (event, token) => {
    if (event.sender !== shellWindow.webContents || typeof token !== 'string') return ''
    return embeddedSource({ transport: 'binding', token, capture: 'partial' })
  })

  await shellWindow.loadURL(`${origin}/shell`)
  const setup = await shellWindow.webContents.executeJavaScript(`window.runNativeHarness(${JSON.stringify(`${origin}/form`)})`, true)
  const lease = setup.lease
  const native = await waitFor(() => nativeViews.views.get(lease), 'native view')
  observedNative = native
  native.view.webContents.debugger.on('message', (_event, method, params) => {
    if (!['Runtime.bindingCalled', 'Page.frameNavigated', 'Runtime.executionContextCreated', 'Runtime.executionContextDestroyed'].includes(method)) return
    const row = { t: Date.now(), method }
    if (method === 'Runtime.bindingCalled') {
      row.name = params?.name
      row.contextId = params?.executionContextId
      try {
        const payload = JSON.parse(String(params?.payload ?? ''))
        row.kind = payload?.kind
      } catch {}
    } else if (method === 'Page.frameNavigated') {
      row.frameId = params?.frame?.id
      row.parent = params?.frame?.parentId !== undefined
    } else {
      row.contextId = params?.context?.id
      row.world = params?.context?.name
      row.frameId = params?.context?.auxData?.frameId
    }
    timeline.push(row)
    if (timeline.length > 80) timeline.shift()
  })
  await waitFor(() => native.autofillContextId !== undefined, 'native isolated world')
  await waitFor(async () => {
    try {
      const answer = await native.view.webContents.debugger.sendCommand('Runtime.evaluate', { expression: 'window.__dshAutofillInpage === true', contextId: native.autofillContextId, returnByValue: true })
      return answer?.result?.value === true
    } catch { return false }
  }, 'native isolated-world install')
  await waitFor(async () => {
    try { return await native.view.webContents.executeJavaScript('document.readyState === "complete" && !!document.querySelector("#name")') }
    catch { return false }
  }, 'native guest form')

  native.view.webContents.focus()
  const click = async (x, y) => {
    const point = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 }
    native.view.webContents.sendInputEvent({ ...point, type: 'mouseDown' })
    native.view.webContents.sendInputEvent({ ...point, type: 'mouseUp' })
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  const point = async selector => {
    const box = await native.view.webContents.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + 4, y: r.y + 4 } })()`)
    await click(box.x, box.y)
  }
  const type = async (selector, text) => {
    await point(selector)
    await native.view.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).focus()`, true)
    native.view.webContents.focus()
    await native.view.webContents.debugger.sendCommand('Input.insertText', { text })
  }
  await type('#name', 'Alice Example')
  await type('#tel', '5550100123')
  await type('#email', 'alice@example.test')
  result.beforeSubmit = await native.view.webContents.executeJavaScript(`(() => ({
    active: document.activeElement && document.activeElement.id,
    values: [...document.querySelectorAll('input')].map(input => [input.id, input.value]),
  }))()`)
  // Native WebContentsView synthetic mouse input is not reliable on every Windows display
  // scale. The untrusted click still primes the in-page network fallback, and the real form
  // navigation/post it starts is the transport behavior this harness needs to exercise.
  // Force one navigation-shaped poll refusal at the same moment: the event must remain in
  // the native queue and be written after the retry instead of retiring the pump.
  await shellWindow.webContents.executeJavaScript('window.injectPollFailure = true', true)
  await native.view.webContents.executeJavaScript(`document.querySelector('#submit').click()`, true)

  await waitFor(() => profiles.length >= 3, 'profile POST write')
  result.firstPollError = await shellWindow.webContents.executeJavaScript('window.firstPollError', true)
  assert.equal(result.firstPollError, 'BROWSER_DOCUMENT_UNACKNOWLEDGED')
  assert.deepEqual(profiles.map(({ kind, value }) => ({ kind, value })), [
    { kind: 'name', value: 'Alice Example' },
    { kind: 'tel', value: '5550100123' },
    { kind: 'email', value: 'alice@example.test' },
  ])
  assert.ok(counts.profilePost > 0, 'chrome relay issued the profile POST write')

  await shellWindow.webContents.executeJavaScript(`window.nativeHarness.request({ op: 'command', lease: ${JSON.stringify(lease)}, method: 'Page.navigate', params: { url: ${JSON.stringify(`${origin}/form`)} } })`, true)
  await waitFor(async () => {
    try { return await native.view.webContents.executeJavaScript('document.readyState === "complete" && !!document.querySelector("#name")') }
    catch { return false }
  }, 'reloaded native guest form')
  native.view.webContents.focus()
  await point('#name')
  await native.view.webContents.executeJavaScript('document.querySelector(\'#name\').focus()', true)
  const dropdown = await waitFor(async () => native.view.webContents.executeJavaScript(`(() => {
    const host = document.querySelector('[data-dsh-autofill]')
    return host !== null && host.style.display === 'block'
  })()`), 'profile dropdown render')
  assert.equal(dropdown, true)
  assert.ok(counts.profileGet > 0, 'chrome relay answered profile queries')
  result.mainWorldBinding = await native.view.webContents.executeJavaScript('typeof window.__dshBrowserAutofill')
  assert.equal(result.mainWorldBinding, 'undefined')

  assert.deepEqual(JSON.parse(readFileSync(profileFile, 'utf8')).map(({ kind, value }) => ({ kind, value })), [
    { kind: 'name', value: 'Alice Example' },
    { kind: 'tel', value: '5550100123' },
    { kind: 'email', value: 'alice@example.test' },
  ])

  result.ok = true
  result.entries = profiles.map(({ kind, value }) => ({ kind, value }))
  result.dropdown = dropdown
  result.counts = counts

  await nativeViews.release(shellWindow.webContents, lease).catch(() => {})
  shellWindow.destroy()
  server.close()
  await guests.shutdown().catch(() => {})
}

run().then(() => {
  console.log('NATIVE_AUTOFILL_RESULT=' + JSON.stringify(result))
  app.exit(0)
}, error => {
  result.timeline = timeline
  if (observedNative !== undefined) {
    result.nativeState = {
      autofillContextId: observedNative.autofillContextId,
      autofillWorldFrameId: observedNative.autofillWorldFrameId,
      autofillMainFrameId: observedNative.autofillMainFrameId,
      queuedKinds: Array.isArray(observedNative.autofill?.events) ? observedNative.autofill.events.map(event => event.kind) : [],
    }
  }
  console.error('NATIVE_AUTOFILL_FAILURE=' + JSON.stringify(result))
  console.error(error)
  app.exit(1)
})
