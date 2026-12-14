/** Real-Electron Tauri/webview autofill harness: isolated-world capture, chrome relay, profile write, and dropdown render. */
const { app, BrowserWindow, webContents } = require('electron')
const http = require('node:http')
const { writeFileSync, readFileSync, mkdtempSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const assert = require('node:assert/strict')
const { createWebviewAutofill } = require('../../desktop-bridge/webview-autofill.mjs')

const result = { ok: false }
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
  window.__dshBrowserWebviewAutofillOutbox = []
  const outboxKey = '__dshBrowserWebviewAutofillOutbox'
  const deliver = (guestId, token, message) => {
    window[outboxKey].push({ guestId, token, message })
    // Production logs a flush marker here, but the harness intentionally does
    // not: reply delivery must survive hosts where console-message is absent.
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
  window.addEventListener('dsh.browser.webview-autofill', event => {
    void (async () => {
      const detail = event.detail
      if (detail === null || typeof detail !== 'object') return
      const message = detail.message
      if (message === null || typeof message !== 'object') return
      if (message.kind === 'profile-record' && Array.isArray(message.entries)) {
        await profileWrite('POST', { entries: message.entries })
        return
      }
      if (message.kind === 'query' && message.context === 'profile' && typeof message.profileKind === 'string' && typeof message.requestId === 'number') {
        const rows = await listProfile(message.profileKind)
        deliver(detail.guestId, detail.token, {
          kind: 'profile',
          token: detail.token,
          requestId: message.requestId,
          entries: rows.map(row => ({ id: row.id, value: row.value })),
        })
      }
    })().catch(error => console.error(error))
  })
`

const shellHtml = origin => `<!doctype html><html><body>
<div id="shell">fixture shell</div>
<webview id="guest" src="${origin}/form" style="width:760px;height:520px"></webview>
<script>${shellScript}</script>
</body></html>`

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

async function waitFor(check, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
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
  const userData = mkdtempSync(join(tmpdir(), 'dsh-webview-autofill-'))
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
      response.end(shellHtml(origin))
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

  const shellWindow = new BrowserWindow({
    show: true,
    width: 900,
    height: 650,
    webPreferences: { webviewTag: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false },
  })
  shellWindow.webContents.on('will-attach-webview', (_event, preferences, params) => {
    Object.assign(preferences, {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      devTools: false,
    })
    params.httpreferrer = ''
  })
  const autofill = createWebviewAutofill({ resolveShell: () => shellWindow.webContents })
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'webview') autofill.attach(contents)
  })
  await shellWindow.loadURL(`${origin}/shell`)
  const guest = await waitFor(() => {
    const found = webContents.getAllWebContents().find(contents => contents.getType() === 'webview')
    return found !== undefined && !found.isDestroyed() ? found : undefined
  }, 'webview guest')

  const autofillContextId = await waitFor(() => autofill._testing.guests.get(String(guest.id))?.autofillContextId, 'isolated-world autofill runtime')
  await waitFor(async () => {
    try {
      const answer = await guest.debugger.sendCommand('Runtime.evaluate', { expression: 'window.__dshAutofillInpage === true', contextId: autofillContextId, returnByValue: true })
      return answer?.result?.value === true
    } catch { return false }
  }, 'isolated-world install')
  await waitFor(async () => {
    try { return await guest.executeJavaScript('document.readyState === "complete" && !!document.querySelector("#name")') }
    catch { return false }
  }, 'guest form')
  shellWindow.focus()
  guest.focus()
  const click = (x, y) => {
    guest.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    guest.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
  }
  const point = async selector => {
    const box = await guest.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + 4, y: r.y + 4 } })()`)
    click(box.x, box.y)
  }
  const type = async (selector, text) => {
    await point(selector)
    await guest.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).focus()`, true)
    guest.focus()
    await guest.insertText(text)
  }
  await type('#name', 'Alice Example')
  await type('#tel', '5550100123')
  await type('#email', 'alice@example.test')
  await point('#submit')

  await waitFor(() => profiles.length >= 3, 'profile POST write')
  assert.deepEqual(profiles.map(({ kind, value }) => ({ kind, value })), [
    { kind: 'name', value: 'Alice Example' },
    { kind: 'tel', value: '5550100123' },
    { kind: 'email', value: 'alice@example.test' },
  ])
  assert.ok(counts.profilePost > 0, 'chrome relay issued the profile POST write')

  await guest.loadURL(`${origin}/form`)
  // Focus as soon as the control exists, before the isolated world is necessarily
  // installed: a fast user can win that race after navigation, and late runtime
  // installation must still query the already-focused field.
  await waitFor(async () => {
    try { return await guest.executeJavaScript('!!document.querySelector("#name")') }
    catch { return false }
  }, 'reloaded guest form')
  guest.focus()
  await point('#name')
  await guest.executeJavaScript('document.querySelector(\'#name\').focus()', true)
  const dropdownVisible = async () => guest.executeJavaScript(`(() => {
    const host = document.querySelector('[data-dsh-autofill]')
    return host !== null && host.style.display === 'block'
  })()`)
  const dropdown = await waitFor(dropdownVisible, 'profile dropdown render')
  assert.equal(dropdown, true)
  assert.ok(counts.profileGet > 0, 'chrome relay answered profile queries')
  result.mainWorldBinding = await guest.executeJavaScript('typeof window.__dshBrowserAutofill')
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

  shellWindow.destroy()
  server.close()
}

run().then(() => {
  console.log('WEBVIEW_AUTOFILL_RESULT=' + JSON.stringify(result))
  app.exit(0)
}, error => {
  console.error(error)
  app.exit(1)
})
