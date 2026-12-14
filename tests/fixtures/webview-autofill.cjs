const { app, BrowserWindow } = require('electron')
const http = require('node:http')
const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

app.setPath('userData', mkdtempSync(join(tmpdir(), 'dsh-webview-autofill-')))
app.disableHardwareAcceleration()

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(check, label, timeoutMs = 10000) {
  const started = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await wait(100)
  }
}

app.whenReady().then(async () => {
  const { createWebviewAutofill } = await import(pathToFileURL(join(__dirname, '../../desktop-bridge/webview-autofill.mjs')).href)
  const server = http.createServer((request, response) => {
    if (request.method === 'POST') {
      request.resume()
      request.once('end', () => {
        response.writeHead(200, { 'content-type': 'text/html' })
        response.end('<html><body>done</body></html>')
      })
      return
    }
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(`<html><body><form method="post" action="/post">
      <input name="custname" autocomplete="name">
      <input name="custtel" type="tel" autocomplete="tel">
      <input name="custemail" type="email" autocomplete="email">
      <input type="submit" value="Submit">
    </form></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const win = new BrowserWindow({
    width: 900,
    height: 700,
    show: true,
    webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  })
  win.webContents.on('will-attach-webview', (_event, preferences, params) => {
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
  const autofill = createWebviewAutofill({ resolveShell: () => win.webContents })
  let guest
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') return
    guest = contents
    autofill.attach(contents)
  })
  const shell = `<!doctype html><html><head><script>
    window.received = [];
    window.addEventListener('dsh.browser.webview-autofill', event => {
      const detail = event.detail || {};
      const message = detail.message || {};
      window.received.push({
        kind: message.kind,
        context: message.context,
        profileKind: message.profileKind,
        requestId: message.requestId,
        entries: Array.isArray(message.entries) ? message.entries.map(entry => ({ kind: entry.kind, value: entry.value })) : undefined,
      });
      if (message.kind === 'query' && message.context === 'profile') {
        setTimeout(() => {
          const outbox = window.__dshBrowserWebviewAutofillOutbox || (window.__dshBrowserWebviewAutofillOutbox = []);
          outbox.push({ guestId: detail.guestId, token: detail.token, message: { kind: 'profile', token: detail.token, requestId: message.requestId, entries: [{ id: 'name-1', value: 'Alice Example' }] } });
          console.debug('dsh-browser-webview-autofill-flush');
        }, 20);
      }
    });
  </script></head><body><webview src="http://127.0.0.1:${port}/form" style="width:800px;height:600px"></webview></body></html>`
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(shell))
  await waitFor(() => guest !== undefined && !guest.isDestroyed(), 'webview guest')
  const received = async () => await win.webContents.executeJavaScript('window.received', true)
  await waitFor(() => autofill._testing.guests.get(String(guest.id))?.autofillContextId !== undefined, 'isolated-world autofill runtime')
  const autofillContextId = autofill._testing.guests.get(String(guest.id)).autofillContextId
  await waitFor(async () => {
    try {
      const answer = await guest.debugger.sendCommand('Runtime.evaluate', { expression: 'window.__dshAutofillInpage === true', contextId: autofillContextId, returnByValue: true })
      return answer?.result?.value === true
    } catch { return false }
  }, 'isolated-world autofill installation')
  win.focus()
  guest.focus()
  const nameBox = await guest.executeJavaScript(`(() => { const row = document.querySelector('[name=custname]').getBoundingClientRect(); return { x: row.left + row.width / 2, y: row.top + row.height / 2 } })()`, true)
  for (const type of ['mouseDown', 'mouseUp']) guest.sendInputEvent({ type, x: Math.round(nameBox.x), y: Math.round(nameBox.y), button: 'left', clickCount: 1 })
  await waitFor(async () => (await received()).some(row => row.kind === 'query' && row.context === 'profile' && row.profileKind === 'name'), 'profile query from the isolated-world autofill runtime')
  await waitFor(async () => await guest.executeJavaScript(`[...document.querySelectorAll('[data-dsh-autofill]')].some(node => node.style.display === 'block')`, true), 'in-page autofill dropdown')

  const type = async (selector, text) => {
    await guest.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).focus()`, true)
    guest.focus()
    await guest.insertText(text)
  }
  await type('[name=custname]', 'Alice Example')
  await type('[name=custtel]', '5550100123')
  await type('[name=custemail]', 'alice@example.test')
  const submitBox = await guest.executeJavaScript(`(() => { const row = document.querySelector('input[type="submit"]').getBoundingClientRect(); return { x: row.left + row.width / 2, y: row.top + row.height / 2 } })()`, true)
  for (const type of ['mouseDown', 'mouseUp']) guest.sendInputEvent({ type, x: Math.round(submitBox.x), y: Math.round(submitBox.y), button: 'left', clickCount: 1 })
  const record = await waitFor(async () => (await received()).find(row => row.kind === 'profile-record'), 'browser-observed profile capture')
  const mainWorldBinding = await guest.executeJavaScript('typeof window.__dshBrowserAutofill', true)
  console.log('WEBVIEW_AUTOFILL_RESULT=' + JSON.stringify({ dropdown: true, mainWorldBinding, entries: record.entries }))
  win.destroy()
  server.close()
  app.quit()
}).catch(error => {
  console.error(error)
  app.exit(1)
})
