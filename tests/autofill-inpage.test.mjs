import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { autofillInpageScript } from '../src/browser/autofill-inpage-script.ts'
import { rememberSubmittedUsername, recalledUsername, clearPairingMemory } from '../src/browser/credential-pairing.ts'
import { otpauthSecret } from '../src/client/browser/otpauth-offers.ts'

const source = autofillInpageScript({ transport: 'binding', token: 'test-token', capture: 'full', extras: '({})' })
const proxiedSource = autofillInpageScript({ transport: 'postmessage', token: 'sidebar-proxied', capture: 'none', extras: '({ loadId: 1, documentId: \'doc\' })' })

const skip = process.env.DSH_TEST_CHROME ? false : 'DSH_TEST_CHROME not set'

/** Trusted key input through CDP: only genuine user gestures may choose a dropdown row. */
async function pressKeys(page, ...keys) {
  for (const key of keys) {
    const code = key === 'Enter' ? 'Enter' : key
    const windowsVirtualKeyCode = key === 'Enter' ? 13 : key === 'ArrowDown' ? 40 : key === 'ArrowUp' ? 38 : 0
    await page.command('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode })
    await page.command('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode })
  }
}

function cdpText(node) {
  let text = node.nodeType === 3 ? String(node.nodeValue || '') : ''
  for (const child of node.children || []) text += cdpText(child)
  for (const shadow of node.shadowRoots || []) text += cdpText(shadow)
  return text
}

function findAutofillShadow(node) {
  if ((node.attributes || []).includes('data-dsh-autofill') && (node.shadowRoots || []).length > 0) return node.shadowRoots[0]
  for (const child of node.children || []) {
    const found = findAutofillShadow(child)
    if (found !== undefined) return found
  }
  return undefined
}

async function autofillShadowText(page) {
  const documentNode = await page.command('DOM.getDocument', { depth: -1, pierce: true })
  const shadow = findAutofillShadow(documentNode.root)
  return shadow === undefined ? '' : cdpText(shadow)
}

function findClassNode(node, className) {
  const attrs = node.attributes || []
  const classIndex = attrs.indexOf('class')
  if (classIndex >= 0 && String(attrs[classIndex + 1]).split(/\s+/u).includes(className)) return node
  for (const child of node.children || []) {
    const found = findClassNode(child, className)
    if (found !== undefined) return found
  }
  return undefined
}

async function shadowPoint(page, className) {
  const documentNode = await page.command('DOM.getDocument', { depth: -1, pierce: true })
  const shadow = findAutofillShadow(documentNode.root)
  const node = shadow === undefined ? undefined : findClassNode(shadow, className)
  assert.ok(node !== undefined, `missing .${className} in autofill shadow`)
  const box = await page.command('DOM.getBoxModel', { nodeId: node.nodeId })
  const quad = box.model.content
  return { x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4, y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4 }
}

async function shadowMetrics(page, className) {
  const documentNode = await page.command('DOM.getDocument', { depth: -1, pierce: true })
  const node = findClassNode(findAutofillShadow(documentNode.root), className)
  assert.ok(node, `missing .${className}`)
  const { object } = await page.command('DOM.resolveNode', { nodeId: node.nodeId })
  const { result } = await page.command('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true,
    functionDeclaration: `function() { const r = this.getBoundingClientRect(); const s = getComputedStyle(this); return { left:r.left, right:r.right, top:r.top, bottom:r.bottom, height:r.height, clientHeight:this.clientHeight, scrollHeight:this.scrollHeight, color:s.color, background:s.backgroundColor, numeric:s.fontVariantNumeric }; }` })
  return result.value
}

test('autofill cards flip, clamp their measured width and scroll in narrow light/dark viewports', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  await page.command('Emulation.setDeviceMetricsOverride', { width: 300, height: 480, deviceScaleFactor: 1, mobile: false })
  await page.navigate('data:text/html,<input type="email" style="position:fixed;right:4px;bottom:8px;width:80px">')
  await page.evaluate(`window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload);
    if (data.kind === 'query' && data.context === 'profile') window.__dshAutofillDeliver(JSON.stringify({ token:'test-token', kind:'profile', requestId:data.requestId,
      entries:Array.from({length:8}, (_,i) => ({id:String(i), value:'long.account.' + i + '@example.test'})) }));
  }; ${source}; document.querySelector('input').focus()`)
  for (const theme of ['light', 'dark']) {
    await page.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    const box = await shadowMetrics(page, 'box')
    const list = await shadowMetrics(page, 'list')
    assert.ok(box.left >= 4 && box.right <= 296, JSON.stringify(box))
    assert.ok(box.bottom < 450 && box.top >= 4 && box.height <= 280, JSON.stringify(box))
    assert.ok(list.scrollHeight > list.clientHeight, JSON.stringify(list))
    assert.equal(box.background, theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(32, 34, 38)')
    assert.match(await autofillShadowText(page), /8 saved/)
  }
  await page.evaluate("document.querySelector('input').style.top = '4px'; document.querySelector('input').style.bottom = 'auto'; dispatchEvent(new Event('resize'))")
  assert.ok((await shadowMetrics(page, 'box')).top > 20, 'top-edge input opens downward')
  await page.evaluate("document.querySelector('input').style.top = '-100px'; dispatchEvent(new Event('resize'))")
  assert.equal(await page.evaluate("document.querySelector('[data-dsh-autofill]').style.display"), 'none', 'offscreen anchor dismisses its card')
})

test('TOTP cards show tabular digits and a countdown ring using the supplied period', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  await page.navigate('data:text/html,<input autocomplete="one-time-code">')
  await page.evaluate(`window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload);
    if (data.kind === 'query') window.__dshAutofillDeliver(JSON.stringify({token:'test-token',kind:'totp',requestId:data.requestId,code:'482910',username:'alex@example.test',remaining:45,period:60}));
  }; ${source}; document.querySelector('input').focus()`)
  assert.equal((await shadowMetrics(page, 'code')).numeric, 'tabular-nums')
  assert.match(await autofillShadowText(page), /45s/)
  const documentNode = await page.command('DOM.getDocument', { depth: -1, pierce: true })
  const timer = findClassNode(findAutofillShadow(documentNode.root), 'timer')
  const { object } = await page.command('DOM.resolveNode', { nodeId: timer.nodeId })
  const result = await page.command('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue:true,
    functionDeclaration: "function() { return this.querySelector('circle').getAttribute('stroke-dashoffset') }" })
  assert.equal(result.result.value, '15.75')
})

test('visible associated labels capture httpbin custname without learning unrelated names', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  await page.navigate('data:text/html,' + encodeURIComponent('<form onsubmit="return false"><label>Customer name: <input name="custname"></label><label for="other">First name</label><input id="other"><span id="family">Family name</span><input aria-labelledby="family" id="last"><label>Company name <input name="companyname"></label><label hidden>Full name<input name="hiddenname"></label><button>Submit</button></form>'))
  await page.evaluate(`window.__sent=[];window.__dshBrowserAutofill=p=>window.__sent.push(JSON.parse(p));${source}`)
  for (const [selector, text] of [['[name=custname]', 'Alice Example'], ['#other', 'Alice'], ['#last', 'Example'], ['[name=companyname]', 'Not a person']]) {
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`)
    await page.command('Input.insertText', { text })
  }
  await page.evaluate("document.querySelector('form').requestSubmit()")
  const records = await page.evaluate("window.__sent.filter(m=>m.kind==='profile-record').flatMap(m=>m.entries)")
  assert.deepEqual(records.map(({kind,value})=>({kind,value})), [
    {kind:'name',value:'Alice Example'}, {kind:'name',value:'Alice'}, {kind:'name',value:'Example'},
  ])
})


test('in-page dropdown source never embeds plaintext account passwords', () => {
  const secret = 'never-injected-password-canary'
  assert.equal(source.includes(secret), false)
  assert.match(source, /data\.password/)
  assert.match(source, /data\.username/)
  assert.match(source, /shadowRoot|attachShadow/)
})

test('in-page script uses no extension or browser-specific APIs', () => {
  assert.equal(source.includes('browser.runtime'), false)
  assert.equal(source.includes('chrome.runtime'), false)
  assert.equal(source.includes('chrome-extension://'), false)
})

test('two-step username pairing expires after five minutes', () => {
  clearPairingMemory()
  rememberSubmittedUsername('owner', 'https://login.example', 'alice@example.test', 1000)
  assert.equal(recalledUsername('owner', 'https://login.example', 299999), 'alice@example.test')
  assert.equal(recalledUsername('owner', 'https://login.example', 301001), undefined)
})

test('otpauth setup parser accepts TOTP URI and rejects non-TOTP secrets', () => {
  assert.equal(otpauthSecret('otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&issuer=Example'), 'JBSWY3DPEHPK3PXP')
  assert.equal(otpauthSecret('otpauth://hotp/Example?secret=JBSWY3DPEHPK3PXP'), undefined)
  assert.equal(otpauthSecret('otpauth://totp/Example?secret=not-valid'), undefined)
})

test('CDP isolated worlds expose the autofill binding without polluting the main world', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<input autocomplete="username">') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.command('Page.enable')
  await page.command('Runtime.enable')
  await page.command('Runtime.addBinding', { name: '__dshBrowserAutofill', executionContextName: 'dsh-browser-autofill' })
  const tree = await page.command('Page.getFrameTree')
  const created = await page.command('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'dsh-browser-autofill' })
  const contextId = created.executionContextId
  await page.command('Runtime.evaluate', { expression: source, returnByValue: true, contextId })
  const isolated = await page.command('Runtime.evaluate', { expression: 'typeof window.__dshBrowserAutofill + ":" + String(window.__dshAutofillInpage === true)', returnByValue: true, contextId })
  assert.equal(isolated.result.value, 'function:true')
  assert.equal(await page.evaluate('typeof window.__dshBrowserAutofill + ":" + String(window.__dshAutofillInpage === true)'), 'undefined:false')
})

test('proxied autofill bootstrap uses a transferred port invisible to window message listeners', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    response.writeHead(200, { 'content-type': 'text/html' })
    if (url.pathname === '/guest') {
      response.end('<script>' + proxiedSource + '</script>'
        + '<input id="u" autocomplete="username">'
        + '<script>window.leaked = 0; window.patched = 0; window.addEventListener("message", event => { if (event.data && event.data.type === "dsh.browser.guest.autofill.reply") window.leaked += 1 });'
        + 'MessagePort.prototype.postMessage = function() { window.patched += 1 };'
        + 'document.querySelector("#u").focus();'
        + 'setTimeout(() => { parent.postMessage({ type: "test-result", leaked: window.leaked, patched: window.patched }, new URL(location.href).origin) }, 500)</script>')
      return
    }
    response.end('<script>window.bootstraps = []; window.legacyAutofill = 0; window.portMessages = []; window.reported = undefined;'
      + 'window.addEventListener("message", event => { const data = event.data;'
      + 'if (data && data.type === "dsh.browser.guest.autofill.channel") { window.bootstraps.push({ loadId: data.loadId, documentId: data.documentId, token: data.token, ports: event.ports.length });'
      + 'const port = event.ports[0]; port.addEventListener("message", message => { window.portMessages.push(message.data); if (message.data.kind === "query") port.postMessage({ type: "dsh.browser.guest.autofill.reply", token: "sidebar-proxied", kind: "accounts", requestId: message.data.requestId, accounts: [] }) }); port.start() }'
      + 'if (data && data.type === "dsh.browser.guest.autofill") window.legacyAutofill += 1;'
      + 'if (data && data.type === "test-result") window.reported = data })</script>'
      + '<iframe sandbox="allow-scripts allow-forms" src="/guest"></iframe>')
  }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  for (const type of ['mousePressed', 'mouseReleased']) await page.command('Input.dispatchMouseEvent', { type, x: 20, y: 20, button: 'left', clickCount: 1 })
  await new Promise(resolve => setTimeout(resolve, 1200))
  const result = await page.evaluate('({ bootstraps: window.bootstraps, legacyAutofill: window.legacyAutofill, portMessages: window.portMessages, reported: window.reported })')
  assert.deepEqual(result.bootstraps, [{ loadId: 1, documentId: 'doc', token: 'sidebar-proxied', ports: 1 }])
  assert.equal(result.legacyAutofill, 0, 'autofill traffic never uses forgeable window messages')
  assert.ok(result.portMessages.some(message => message.kind === 'query'), JSON.stringify(result.portMessages))
  assert.equal(result.reported?.leaked, 0, 'host replies on the port are invisible to guest window listeners')
  assert.equal(result.reported?.patched, 0, 'the runtime uses its captured port method rather than a monkeypatched prototype')
})

test('dropdown fills a single OTP input only after explicit selection', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const html = '<input id="otp" autocomplete="one-time-code"><script>window.messages=[]</script>'
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  const url = `http://127.0.0.1:${server.address().port}/`
  await page.navigate(url)
  await page.evaluate(`window.__dshBrowserAutofill = payload => { const data = JSON.parse(payload); if (data.kind === 'query') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'totp', requestId: data.requestId, code: '123456', remaining: 20, username: 'alice' })); }; ${source}`)
  await page.evaluate("document.querySelector('#otp').focus()")
  await new Promise(resolve => setTimeout(resolve, 100))
  await pressKeys(page, 'ArrowDown', 'Enter')
  assert.equal(await page.evaluate("document.querySelector('#otp').value"), '123456')
  assert.equal(await autofillShadowText(page).then(text => text.includes('never-injected-password-canary')), false)
})

test('dropdown distributes six OTP digits across split inputs', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<div id="g"><input maxlength="1"><input maxlength="1"><input maxlength="1"><input maxlength="1"><input maxlength="1"><input maxlength="1"></div>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__dshBrowserAutofill = payload => { const data = JSON.parse(payload); if (data.kind === 'query') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'totp', requestId: data.requestId, code: '654321', remaining: 20, username: 'alice' })); }; ${source}`)
  await page.evaluate("document.querySelector('#g input').focus()")
  await new Promise(resolve => setTimeout(resolve, 100))
  await pressKeys(page, 'ArrowDown', 'Enter')
  assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#g input')].map(input => input.value)"), ['6', '5', '4', '3', '2', '1'])
})

test('account dropdown shows metadata only and a pick fills the login form', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<form><input id="u" autocomplete="username"><input id="p" type="password" autocomplete="current-password"></form>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload);
    window.__sent = window.__sent || [];
    window.__sent.push(data);
    if (data.kind === 'query') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'accounts', requestId: data.requestId, accounts: [{ id: 'c1', username: 'alice@example.test', origin: 'http://127.0.0.1', matchKind: 'exact' }] }));
    if (data.kind === 'fill') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'fill', requestId: data.requestId, username: 'alice@example.test', password: 'acct-secret-canary', origin: '' }));
  }; ${source}`)
  await page.evaluate("document.querySelector('#u').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  const shadowText = await autofillShadowText(page)
  assert.ok(shadowText.includes('alice@example.test'), shadowText)
  assert.equal(shadowText.includes('acct-secret-canary'), false)
  await pressKeys(page, 'ArrowDown', 'Enter')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(await page.evaluate("document.querySelector('#u').value"), 'alice@example.test')
  assert.equal(await page.evaluate("document.querySelector('#p').value"), 'acct-secret-canary')
  const fillRequests = await page.evaluate("window.__sent.filter(message => message.kind === 'fill').length")
  assert.equal(fillRequests, 1)
})

test('a delayed confirmed fill keeps the originally selected login form', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const html = '<form><input id="u1" autocomplete="username"><input id="p1" type="password" autocomplete="current-password"></form>'
    + '<form><input id="u2" autocomplete="username"><input id="p2" type="password" autocomplete="current-password"></form>'
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload);
    if (data.kind === 'query') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'accounts', requestId: data.requestId, accounts: [{ id: 'c1', username: 'alice@example.test', origin: 'http://127.0.0.1', matchKind: 'exact' }] }));
    if (data.kind === 'fill') window.__pendingFill = data;
  }; ${source}`)
  await page.evaluate("document.querySelector('#u1').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  await pressKeys(page, 'ArrowDown', 'Enter')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await page.evaluate("typeof window.__pendingFill"), 'object')
  await page.evaluate("document.querySelector('#u2').focus()")
  await new Promise(resolve => setTimeout(resolve, 250))
  await page.evaluate("(() => { const data = window.__pendingFill; window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'fill', requestId: data.requestId, username: 'alice@example.test', password: 'delayed-secret-canary', origin: '' })) })()")
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(await page.evaluate("document.querySelector('#u1').value"), 'alice@example.test')
  assert.equal(await page.evaluate("document.querySelector('#p1').value"), 'delayed-secret-canary')
  assert.equal(await page.evaluate("document.querySelector('#p2').value"), '')
})

test('a username-only step-1 submission emits capture-username, a password-only step-2 emits capture-password', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const html = '<form id="f1" method="post" action="/next" onsubmit="return false"><input id="u" autocomplete="username" name="username"><button>next</button></form>'
    + '<form id="f2" method="post" action="/login" onsubmit="return false"><input id="p" type="password" autocomplete="current-password"><button>go</button></form>'
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`)
  await page.evaluate("(() => { const input = document.querySelector('#u'); input.value = 'alice@example.test'; input.dispatchEvent(new Event('input', { bubbles: true })) })()")
  await page.evaluate("document.querySelector('#f1').requestSubmit ? document.querySelector('#f1').requestSubmit() : document.querySelector('#f1').submit()")
  await new Promise(resolve => setTimeout(resolve, 300))
  const step1 = await page.evaluate("window.__sent.filter(message => message.kind === 'capture-username')")
  assert.equal(step1.length, 1)
  assert.equal(step1[0].username, 'alice@example.test')
  // A real two-step flow re-renders without the username field; remove it so step 2 stands alone.
  await page.evaluate("document.querySelector('#f1').remove()")
  await page.evaluate("(() => { const input = document.querySelector('#p'); input.value = 'step2-secret'; input.dispatchEvent(new Event('input', { bubbles: true })) })()")
  await page.evaluate("document.querySelector('#f2').requestSubmit ? document.querySelector('#f2').requestSubmit() : document.querySelector('#f2').submit()")
  await new Promise(resolve => setTimeout(resolve, 300))
  const step2 = await page.evaluate("window.__sent.filter(message => message.kind === 'capture-password')")
  assert.equal(step2.length, 1)
  assert.equal(step2[0].password, 'step2-secret')
  assert.equal(await page.evaluate("window.__sent.filter(message => message.kind === 'capture').length"), 0)
})

test('a full login submission emits one capture with username and password', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<form method="post" action="/login" onsubmit="return false"><input name="username" autocomplete="username"><input type="password" autocomplete="current-password"><button>sign in</button></form>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`)
  await page.evaluate(`(() => {
    const [user, pass] = document.querySelectorAll('input');
    user.value = 'alice'; user.dispatchEvent(new Event('input', { bubbles: true }));
    pass.value = 'capture-canary'; pass.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('form').requestSubmit ? document.querySelector('form').requestSubmit() : document.querySelector('form').submit();
  })()`)
  await new Promise(resolve => setTimeout(resolve, 300))
  const captures = await page.evaluate("window.__sent.filter(message => message.kind === 'capture')")
  assert.equal(captures.length, 1)
  assert.equal(captures[0].username, 'alice')
  assert.equal(captures[0].password, 'capture-canary')
})

test('isolated-world capture uses browser-observed network bodies for JavaScript logins', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const networkEvents = []
  page.onEvent(event => {
    if (event.method === 'Network.requestWillBeSent') networkEvents.push(event.params)
  })
  const server = await import('node:http').then(({ createServer }) => createServer((request, response) => {
    if (request.url === '/login') { response.writeHead(200, { 'content-type': 'text/plain' }); response.end('ok'); return }
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<input id="u" autocomplete="username"><input id="p" type="password" autocomplete="current-password"><button id="analytics">sign in</button><button id="b">sign in</button><button id="json">sign in</button>'
      + '<script>document.querySelector("#analytics").addEventListener("click", () => { fetch("/analytics", { method: "POST", body: new URLSearchParams({ event: "click" }) }) });'
      + 'document.querySelector("#b").addEventListener("click", () => { fetch("/login", { method: "POST", body: new URLSearchParams({ username: document.querySelector("#u").value, password: document.querySelector("#p").value }) }) });'
      + 'document.querySelector("#json").addEventListener("click", () => { fetch("/login-json", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: document.querySelector("#u").value, password: document.querySelector("#p").value }) }) })</script>')
  }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.command('Network.enable', { maxResourceBufferSize: 0, maxTotalBufferSize: 0 })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.command('Page.enable')
  const tree = await page.command('Page.getFrameTree')
  const created = await page.command('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'dsh-browser-autofill' })
  const contextId = created.executionContextId
  await page.command('Runtime.evaluate', { expression: `window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`, returnByValue: true, contextId })
  await page.evaluate(`(() => {
    const user = document.querySelector('#u'); const pass = document.querySelector('#p');
    user.value = 'alice'; user.dispatchEvent(new Event('input', { bubbles: true }));
    pass.value = 'fetch-capture-\\u0027\\u0022-canary'; pass.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#analytics').click();
  })()`)
  for (let attempt = 0; attempt < 30 && !networkEvents.some(event => event.request?.method === 'POST' && event.request?.url?.endsWith('/analytics')); attempt += 1) await new Promise(resolve => setTimeout(resolve, 50))
  const analytics = networkEvents.find(event => event.request?.method === 'POST' && event.request?.url?.endsWith('/analytics'))
  assert.ok(analytics?.request?.postData?.includes('event=click'), JSON.stringify(analytics))
  await page.command('Runtime.evaluate', { expression: `window.__dshAutofillDeliver({ token: 'test-token', kind: 'network', method: 'POST', body: ${JSON.stringify(analytics.request.postData)} })`, returnByValue: true, contextId })
  await new Promise(resolve => setTimeout(resolve, 100))
  const premature = await page.command('Runtime.evaluate', { expression: "window.__sent.filter(message => message.kind === 'capture')", returnByValue: true, contextId })
  assert.equal(premature.result.value.length, 0, 'a confident click plus an unrelated POST must not capture the password')
  await page.evaluate("document.querySelector('#b').click()")
  for (let attempt = 0; attempt < 30 && !networkEvents.some(event => event.request?.method === 'POST' && event.request?.url?.endsWith('/login')); attempt += 1) await new Promise(resolve => setTimeout(resolve, 50))
  const post = networkEvents.find(event => event.request?.method === 'POST' && event.request?.url?.endsWith('/login'))
  assert.ok(post?.request?.postData?.includes('fetch-capture-%27%22-canary'), JSON.stringify(post))
  const body = JSON.stringify(post.request.postData)
  await page.command('Runtime.evaluate', { expression: `window.__dshAutofillDeliver({ token: 'test-token', kind: 'network', method: 'POST', body: ${body} })`, returnByValue: true, contextId })
  await new Promise(resolve => setTimeout(resolve, 150))
  const captures = await page.command('Runtime.evaluate', { expression: "window.__sent.filter(message => message.kind === 'capture')", returnByValue: true, contextId })
  assert.equal(captures.result.value.length, 1)
  assert.equal(captures.result.value[0].username, 'alice')
  assert.equal(captures.result.value[0].password, 'fetch-capture-\u0027\u0022-canary')
  await page.evaluate(`(() => {
    const pass = document.querySelector('#p'); pass.value = 'json-capture-\\u0022-canary'; pass.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#json').click();
  })()`)
  for (let attempt = 0; attempt < 30 && !networkEvents.some(event => event.request?.method === 'POST' && event.request?.url?.endsWith('/login-json')); attempt += 1) await new Promise(resolve => setTimeout(resolve, 50))
  const jsonPost = networkEvents.find(event => event.request?.method === 'POST' && event.request?.url?.endsWith('/login-json'))
  assert.ok(jsonPost?.request?.postData?.includes('json-capture-\\"-canary'), JSON.stringify(jsonPost))
  await page.command('Runtime.evaluate', { expression: `window.__dshAutofillDeliver({ token: 'test-token', kind: 'network', method: 'POST', body: ${JSON.stringify(jsonPost.request.postData)} })`, returnByValue: true, contextId })
  await new Promise(resolve => setTimeout(resolve, 150))
  const jsonCaptures = await page.command('Runtime.evaluate', { expression: "window.__sent.filter(message => message.kind === 'capture')", returnByValue: true, contextId })
  assert.equal(jsonCaptures.result.value.length, 2)
  assert.equal(jsonCaptures.result.value[1].password, 'json-capture-\u0022-canary')
})

test('isolated-world capture records multipart profile values from browser-observed bodies', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const networkEvents = []
  page.onEvent(event => {
    if (event.method === 'Network.requestWillBeSent') networkEvents.push(event.params)
  })
  const server = await import('node:http').then(({ createServer }) => createServer((request, response) => {
    if (request.url === '/save') { response.writeHead(200, { 'content-type': 'text/plain' }); response.end('ok'); return }
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<input id="email" type="email"><button id="save">save</button>'
      + '<script>document.querySelector("#save").addEventListener("click", () => { const body = new FormData(); body.append("email", document.querySelector("#email").value); fetch("/save", { method: "POST", body }) })</script>')
  }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.command('Network.enable', { maxResourceBufferSize: 0, maxTotalBufferSize: 0 })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.command('Page.enable')
  const tree = await page.command('Page.getFrameTree')
  const created = await page.command('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'dsh-browser-autofill' })
  const contextId = created.executionContextId
  await page.command('Runtime.evaluate', { expression: `window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`, returnByValue: true, contextId })
  await page.evaluate("document.querySelector('#email').focus()")
  await page.command('Input.insertText', { text: 'multipart@example.test' })
  await page.evaluate("document.querySelector('#save').click()")
  for (let attempt = 0; attempt < 30 && !networkEvents.some(event => event.request?.method === 'POST' && event.request?.url?.endsWith('/save')); attempt += 1) await new Promise(resolve => setTimeout(resolve, 50))
  const post = networkEvents.find(event => event.request?.method === 'POST' && event.request?.url?.endsWith('/save'))
  assert.ok(post !== undefined, 'missing multipart POST event')
  let body = post.request?.postData
  if (typeof body !== 'string') body = (await page.command('Network.getRequestPostData', { requestId: post.requestId }).catch(() => undefined))?.postData
  assert.equal(typeof body, 'string', JSON.stringify(post))
  const headers = post.request?.headers ?? {}
  const contentType = String(headers['Content-Type'] ?? headers['content-type'] ?? '')
  assert.match(contentType, /multipart\/form-data/i, JSON.stringify(headers))
  await page.command('Runtime.evaluate', { expression: `window.__dshAutofillDeliver({ token: 'test-token', kind: 'network', method: 'POST', body: ${JSON.stringify(body)}, contentType: ${JSON.stringify(contentType)} })`, returnByValue: true, contextId })
  await new Promise(resolve => setTimeout(resolve, 150))
  const writes = await page.command('Runtime.evaluate', { expression: "window.__sent.filter(message => message.kind === 'profile-record')", returnByValue: true, contextId })
  assert.equal(writes.result.value.length, 1)
  assert.deepEqual(writes.result.value[0].entries.map(entry => entry.value), ['multipart@example.test'])
})

test('a filled-in password is not recaptured as a new candidate', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<form method="post" action="/login" onsubmit="return false"><input name="username" autocomplete="username"><input type="password" autocomplete="current-password"><button>sign in</button></form>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => {
    window.__sent.push(JSON.parse(payload));
    const data = JSON.parse(payload);
    if (data.kind === 'fill') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'fill', requestId: data.requestId, username: 'alice', password: 'refilled-canary', origin: '' }));
    if (data.kind === 'query') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'accounts', requestId: data.requestId, accounts: [{ id: 'c1', username: 'alice', origin: 'http://127.0.0.1', matchKind: 'exact' }] }));
  }; ${source}`)
  await page.evaluate("document.querySelector('input').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  await pressKeys(page, 'ArrowDown', 'Enter')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(await page.evaluate("document.querySelector('input[type=password]').value"), 'refilled-canary')
  await page.evaluate("document.querySelector('form').requestSubmit ? document.querySelector('form').requestSubmit() : document.querySelector('form').submit()")
  await new Promise(resolve => setTimeout(resolve, 300))
  const captures = await page.evaluate("window.__sent.filter(message => message.kind === 'capture')")
  assert.equal(captures.length, 0)
})

test('new-password fields offer a strong password that fills both password inputs', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<form><input type="password" autocomplete="new-password"><input type="password" autocomplete="new-password" id="confirm"></form>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => {
    window.__sent.push(JSON.parse(payload));
    const data = JSON.parse(payload);
    if (data.kind === 'strong-password') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'strong-password', requestId: data.requestId, password: 'Gen3rat3d!StrongPassword' }));
  }; ${source}`)
  await page.evaluate("document.querySelector('input').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  const shadowText = await autofillShadowText(page)
  assert.ok(shadowText.includes('Use strong password'), shadowText)
  await pressKeys(page, 'ArrowDown', 'Enter')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(await page.evaluate("document.querySelectorAll('input')[0].value"), 'Gen3rat3d!StrongPassword')
  assert.equal(await page.evaluate("document.querySelectorAll('input')[1].value"), 'Gen3rat3d!StrongPassword')
})

test('otpauth setup URIs in the page are reported once', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<div>otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&amp;issuer=Example</div><button>ok</button>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`)
  await page.evaluate("document.querySelector('button').click()")
  await new Promise(resolve => setTimeout(resolve, 300))
  const reports = await page.evaluate("window.__sent.filter(message => message.kind === 'otpauth')")
  assert.equal(reports.length, 1)
  assert.ok(reports[0].uri.startsWith('otpauth://totp/'))
})

test('a sign-up password+confirm pair with equal values captures once', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<form method="post" action="/signup" onsubmit="return false"><input name="username" autocomplete="username"><input type="password" autocomplete="new-password"><input type="password" autocomplete="new-password"><button>sign up</button></form>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`)
  await page.evaluate(`(() => {
    const [user, pass, confirm] = document.querySelectorAll('input');
    user.value = 'alice'; user.dispatchEvent(new Event('input', { bubbles: true }));
    pass.value = 'signup-secret'; pass.dispatchEvent(new Event('input', { bubbles: true }));
    confirm.value = 'signup-secret'; confirm.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('form').requestSubmit();
  })()`)
  await new Promise(resolve => setTimeout(resolve, 300))
  const captures = await page.evaluate("window.__sent.filter(message => message.kind === 'capture')")
  assert.equal(captures.length, 1)
  assert.equal(captures[0].password, 'signup-secret')
})

test('Enter on a fresh dropdown submits as typed instead of replacing the input', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<form method="post" action="/login" onsubmit="return false"><input id="u" autocomplete="username"><input id="p" type="password" autocomplete="current-password"><button>go</button></form>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => {
    window.__sent.push(JSON.parse(payload));
    const data = JSON.parse(payload);
    if (data.kind === 'query') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'accounts', requestId: data.requestId, accounts: [{ id: 'c1', username: 'alice', origin: 'http://127.0.0.1', matchKind: 'exact' }] }));
  }; ${source}`)
  await page.evaluate("(() => { const input = document.querySelector('#p'); input.value = 'typed-by-hand'; input.dispatchEvent(new Event('input', { bubbles: true })) })()")
  await page.evaluate("document.querySelector('#p').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  await pressKeys(page, 'Enter')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(await page.evaluate("document.querySelector('#p').value"), 'typed-by-hand')
  assert.equal(await page.evaluate("window.__sent.filter(message => message.kind === 'fill').length"), 0)
})

test('a related account fills only the username, never a cross-origin secret', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<form><input id="u" autocomplete="username"><input id="p" type="password" autocomplete="current-password"></form>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => {
    window.__sent.push(JSON.parse(payload));
    const data = JSON.parse(payload);
    if (data.kind === 'query') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'accounts', requestId: data.requestId, accounts: [{ id: 'c2', username: 'bob@sibling.test', origin: 'http://sibling.example', matchKind: 'related' }] }));
  }; ${source}`)
  await page.evaluate("document.querySelector('#u').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  await pressKeys(page, 'ArrowDown', 'Enter')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(await page.evaluate("document.querySelector('#u').value"), 'bob@sibling.test')
  assert.equal(await page.evaluate("document.querySelector('#p').value"), '')
  assert.equal(await page.evaluate("window.__sent.filter(message => message.kind === 'fill').length"), 0)
})


test('stale profile replies cannot reopen a newer field with the wrong kind', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const html = '<input id="email" type="email"><input id="phone" type="tel">'
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__queries = []; window.__dshBrowserAutofill = payload => { window.__queries.push(JSON.parse(payload)) }; ${source}`)
  await page.evaluate("document.querySelector('#email').focus()")
  await new Promise(resolve => setTimeout(resolve, 30))
  await page.evaluate("document.querySelector('#phone').focus()")
  await new Promise(resolve => setTimeout(resolve, 30))
  const emailQuery = await page.evaluate("window.__queries.find(message => message.context === 'profile' && message.profileKind === 'email')")
  const phoneQuery = await page.evaluate("window.__queries.find(message => message.context === 'profile' && message.profileKind === 'tel')")
  assert.ok(emailQuery !== undefined)
  assert.ok(phoneQuery !== undefined)
  const deliver = message => page.evaluate(`window.__dshAutofillDeliver(${JSON.stringify(JSON.stringify(message))})`)
  await deliver({ token: 'test-token', kind: 'profile', requestId: emailQuery.requestId, entries: [{ id: 'stale', value: 'stale@example.test' }] })
  assert.equal((await autofillShadowText(page)).includes('stale@example.test'), false)
  await deliver({ token: 'test-token', kind: 'profile', requestId: phoneQuery.requestId, entries: [{ id: 'phone', value: '5550100123' }] })
  assert.equal((await autofillShadowText(page)).includes('5550100123'), true)
})

test('profile field classification covers autocomplete, input types, and English and Chinese hints', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const html = '<input id="email" type="email">'
    + '<input id="zhmail" placeholder="\u90ae\u7bb1">'
    + '<input id="phone" autocomplete="tel-national">'
    + '<input id="zhphone" placeholder="\u624b\u673a">'
    + '<input id="name" autocomplete="given-name">'
    + '<input id="zhname" placeholder="\u59d3\u540d">'
    + '<input id="user" placeholder="nickname">'
    + '<input id="zhuser" placeholder="\u6635\u79f0">'
    + '<input id="mail" name="mail">'
    + '<input id="camel" name="emailAddress">'
    + '<input id="loweremail" name="emailaddress">'
    + '<input id="upperemail" name="EMAILAddress">'
    + '<input id="leadingemail" name="eMail">'
    + '<input id="useremail" name="useremail">'
    + '<input id="usernamecamel" name="userName">'
    + '<input id="loginname" name="loginName">'
    + '<input id="holder" name="accountHolderName">'
    + '<input id="firstname" name="userfirstname">'
    + '<input id="voicemail" name="voicemailNumber">'
    + '<input id="emailsubject" name="emailsubject">'
    + '<input id="recipient" name="email" aria-label="Message recipient email address">'
    + '<input id="usernameguide" name="username" aria-label="Username (first name + last initial)">'
    + '<input id="full-name" name="user.name">'
    + '<input id="address" autocomplete="address-line1" placeholder="Mailing address">'
    + '<input id="cc" type="tel" autocomplete="cc-number">'
    + '<input id="otp" type="tel" autocomplete="one-time-code">'
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`)
  const expected = { email: 'email', zhmail: 'email', mail: 'email', camel: 'email', loweremail: 'email', upperemail: 'email', leadingemail: 'email', useremail: 'email', phone: 'tel', zhphone: 'tel', name: 'name', zhname: 'name', user: 'username', zhuser: 'username', usernamecamel: 'username', loginname: 'username', holder: 'name', firstname: 'name', recipient: 'email', usernameguide: 'username', 'full-name': 'name' }
  for (const [id, kind] of Object.entries(expected)) {
    await page.evaluate(`document.querySelector('#${id}').focus()`)
    await new Promise(resolve => setTimeout(resolve, 30))
    const query = await page.evaluate(`window.__sent.at(-1)`)
    assert.equal(query?.context, 'profile', id)
    assert.equal(query?.profileKind, kind, id)
    await page.evaluate('document.activeElement.blur()')
  }
  for (const id of ['address', 'cc', 'otp', 'voicemail', 'emailsubject']) {
    const before = await page.evaluate('window.__sent.length')
    await page.evaluate(`document.querySelector('#${id}').focus()`)
    await new Promise(resolve => setTimeout(resolve, 60))
    const messages = await page.evaluate('window.__sent')
    assert.equal(messages.slice(before).some(message => message.context === 'profile'), false, id)
    if (id === 'address' || id === 'cc') assert.equal(messages.length, before, id)
    if (id === 'otp') assert.equal(messages.at(-1)?.context, 'otp', id)
    await page.evaluate('document.activeElement.blur()')
  }
})

test('profile suggestions prefix-filter and fill only after explicit selection', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<input id="email" type="email">') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload);
    if (data.kind === 'query') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'profile', requestId: data.requestId, entries: [
      { id: 'one', value: 'aa-person@example.test' },
      { id: 'two', value: 'ab-person@example.test' },
      { id: 'three', value: 'beta@example.test' },
    ] }));
  }; ${source}`)
  await page.evaluate("document.querySelector('#email').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(await page.evaluate("document.querySelector('[data-dsh-autofill]')?.shadowRoot ?? null"), null)
  const initial = await autofillShadowText(page)
  assert.ok(initial.includes('aa-person@example.test'), initial)
  assert.ok(initial.includes('beta@example.test'), initial)
  await page.evaluate("(() => { const input = document.querySelector('#email'); input.value = 'aa'; input.dispatchEvent(new Event('input', { bubbles: true })) })()")
  await new Promise(resolve => setTimeout(resolve, 50))
  const filtered = await autofillShadowText(page)
  assert.ok(filtered.includes('aa-person@example.test'), filtered)
  assert.equal(filtered.includes('ab-person@example.test'), false, filtered)
  assert.equal(filtered.includes('beta@example.test'), false, filtered)
  await pressKeys(page, 'ArrowDown', 'Enter')
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(await page.evaluate("document.querySelector('#email').value"), 'aa-person@example.test')
})

test('the inline delete control removes one profile suggestion and reports it once', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<input id="email" type="email">') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload); window.__sent.push(data);
    if (data.kind === 'query') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'profile', requestId: data.requestId, entries: [
      { id: 'one', value: 'person@example.test' }, { id: 'two', value: 'other@example.test' },
    ] }));
  }; ${source}`)
  await page.evaluate("document.querySelector('#email').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  const point = await shadowPoint(page, 'remove')
  await page.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await page.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await new Promise(resolve => setTimeout(resolve, 100))
  const deletes = await page.evaluate("window.__sent.filter(message => message.kind === 'profile-delete')")
  assert.equal(deletes.length, 1)
  assert.equal(deletes[0].id, 'one')
  const text = await autofillShadowText(page)
  assert.equal(text.includes('person@example.test'), false, text)
  assert.ok(text.includes('other@example.test'), text)
})

test('form submission records only allowed non-sensitive profile values', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const html = '<form id="contact" method="post" action="/save" onsubmit="return false">'
    + '<input id="email" type="email">'
    + '<input id="name" autocomplete="name">'
    + '<input id="phone" autocomplete="tel">'
    + '<input id="otp" type="tel" autocomplete="one-time-code">'
    + '<input id="card" type="tel" autocomplete="cc-number">'
    + '<input id="cvv" type="tel" maxlength="4">'
    + '<input id="secret" type="password" value="not-a-profile-value">'
    + '</form>'
    + '<form id="login" method="post" action="/login" onsubmit="return false">'
    + '<input id="authuser" name="username" autocomplete="off">'
    + '<input type="password" value="secret">'
    + '</form>'
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`)
  const type = async (selector, text) => {
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`)
    await page.command('Input.insertText', { text })
  }
  await type('#email', 'person@example.test')
  await type('#name', 'Alice Example')
  await type('#phone', '+1 555 0100')
  await type('#otp', '123456')
  await type('#card', '4111111111111111')
  await type('#cvv', '123')
  await page.evaluate("document.querySelector('#contact').requestSubmit()")
  await new Promise(resolve => setTimeout(resolve, 200))
  const writes = await page.evaluate("window.__sent.filter(message => message.kind === 'profile-record')")
  assert.equal(writes.length, 1)
  const entries = writes[0].entries
  assert.deepEqual(entries.map(entry => entry.kind).sort(), ['email', 'name', 'tel'])
  assert.equal(JSON.stringify(entries).includes('123456'), false)
  assert.equal(JSON.stringify(entries).includes('4111111111111111'), false)
  assert.equal(entries.some(entry => entry.value === '123'), false)
  assert.equal(JSON.stringify(entries).includes('not-a-profile-value'), false)
  await type('#authuser', 'alice')
  await page.evaluate("document.querySelector('#login').requestSubmit()")
  await new Promise(resolve => setTimeout(resolve, 200))
  const allWrites = await page.evaluate("window.__sent.filter(message => message.kind === 'profile-record')")
  assert.equal(JSON.stringify(allWrites).includes('alice'), false)
})

test('an autocomplete-username field keeps account lookup and falls back to profile history', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<input id="user" autocomplete="username">') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload); window.__sent.push(data);
    if (data.kind === 'query' && data.context === 'login') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'accounts', requestId: data.requestId, accounts: [] }));
    if (data.kind === 'query' && data.context === 'profile') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'profile', requestId: data.requestId, entries: [{ id: 'p1', value: 'typed-username' }] }));
  }; ${source}`)
  await page.evaluate("document.querySelector('#user').focus()")
  await new Promise(resolve => setTimeout(resolve, 180))
  const contexts = await page.evaluate("window.__sent.filter(message => message.kind === 'query').map(message => message.context + ':' + (message.profileKind || ''))")
  assert.deepEqual(contexts, ['login:', 'profile:username'])
  const shadowText = await autofillShadowText(page)
  assert.ok(shadowText.includes('typed-username'), shadowText)
})

test('an email-first field merges saved accounts with profile history', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<input id="email" type="email">') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload); window.__sent.push(data);
    if (data.kind === 'query' && data.context === 'login') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'accounts', requestId: data.requestId, accounts: [{ id: 'c1', username: 'saved@example.test', origin: 'http://127.0.0.1', matchKind: 'exact' }] }));
    if (data.kind === 'query' && data.context === 'profile') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'profile', requestId: data.requestId, entries: [{ id: 'p1', value: 'typed@example.test' }] }));
  }; ${source}`)
  await page.evaluate("document.querySelector('#email').focus()")
  await new Promise(resolve => setTimeout(resolve, 180))
  const shadowText = await autofillShadowText(page)
  assert.ok(shadowText.includes('saved@example.test'), shadowText)
  assert.ok(shadowText.includes('typed@example.test'), shadowText)
})

test('filtering away a highlighted profile row resets the implicit selection', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<form onsubmit="return false"><input id="email" type="email"></form>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload);
    if (data.kind === 'query' && data.context === 'profile') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'profile', requestId: data.requestId, entries: [
      { id: 'one', value: 'aa-person@example.test' }, { id: 'two', value: 'ab-person@example.test' },
    ] }));
  }; ${source}`)
  await page.evaluate("document.querySelector('#email').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  await pressKeys(page, 'ArrowDown')
  await page.evaluate("(() => { const input = document.querySelector('#email'); input.value = 'ab'; input.dispatchEvent(new Event('input', { bubbles: true })) })()")
  await new Promise(resolve => setTimeout(resolve, 50))
  await pressKeys(page, 'Enter')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(await page.evaluate("document.querySelector('#email').value"), 'ab')
})


test('a saved account fills an eMail login field from the password step', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<form><input id="email" name="eMail"><input id="password" type="password"></form>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload);
    if (data.kind === 'query' && data.context === 'login') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'accounts', requestId: data.requestId, accounts: [{ id: 'c1', username: 'saved@example.test', origin: 'http://127.0.0.1', matchKind: 'exact' }] }));
    if (data.kind === 'fill') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'fill', requestId: data.requestId, username: 'saved@example.test', password: 'secret', origin: '' }));
  }; ${source}`)
  await page.evaluate("document.querySelector('#password').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  await pressKeys(page, 'ArrowDown', 'Enter')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(await page.evaluate("document.querySelector('#email').value"), 'saved@example.test')
  assert.equal(await page.evaluate("document.querySelector('#password').value"), 'secret')
})

test('a saved account fills the focused email field when a form has several', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<form><input id="first" type="email"><input id="second" type="email"></form>') }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__dshBrowserAutofill = payload => {
    const data = JSON.parse(payload);
    if (data.kind === 'query' && data.context === 'login') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'accounts', requestId: data.requestId, accounts: [{ id: 'c1', username: 'saved@example.test', origin: 'http://127.0.0.1', matchKind: 'exact' }] }));
    if (data.kind === 'fill') window.__dshAutofillDeliver(JSON.stringify({ token: 'test-token', kind: 'fill', requestId: data.requestId, username: 'saved@example.test', password: 'secret', origin: '' }));
  }; ${source}`)
  await page.evaluate("document.querySelector('#second').focus()")
  await new Promise(resolve => setTimeout(resolve, 150))
  await pressKeys(page, 'ArrowDown', 'Enter')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(await page.evaluate("document.querySelector('#first').value"), '')
  assert.equal(await page.evaluate("document.querySelector('#second').value"), 'saved@example.test')
})

test('formatted telephone values still enter profile history', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const html = '<form id="contact" onsubmit="return false"><input id="phone" type="tel"></form>'
    + '<script>document.querySelector("#phone").addEventListener("input", event => { const digits = event.target.value.replace(/\\D/g, ""); if (digits.length === 10) event.target.value = digits.slice(0, 3) + "-" + digits.slice(3, 6) + "-" + digits.slice(6); })</script>'
  const server = await import('node:http').then(({ createServer }) => createServer((_, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(html) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`)
  await page.evaluate("document.querySelector('#phone').focus()")
  await page.command('Input.insertText', { text: '5550100123' })
  assert.equal(await page.evaluate("document.querySelector('#phone').value"), '555-010-0123')
  await page.evaluate("document.querySelector('#contact').requestSubmit()")
  await new Promise(resolve => setTimeout(resolve, 180))
  const writes = await page.evaluate("window.__sent.filter(message => message.kind === 'profile-record')")
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].entries.map(entry => entry.value), ['555-010-0123'])
})

test('javascript form submissions record profile values after network confirmation', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const html = '<form id="contact" onsubmit="return false"><input id="email" type="email"><input id="fullname" name="name"><button id="save" type="button">Save</button></form>'
    + '<script>document.querySelector("#save").addEventListener("click", () => { fetch("/save", { method: "POST", body: new URLSearchParams({ email: document.querySelector("#email").value, choice: "Annual" }) }) })</script>'
  const server = await import('node:http').then(({ createServer }) => createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(request.url === '/save' ? 'ok' : html) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`)
  await page.evaluate("document.querySelector('#email').focus()")
  await page.command('Input.insertText', { text: 'person@example.test' })
  await page.evaluate("document.querySelector('#fullname').focus()")
  await page.command('Input.insertText', { text: 'Ann' })
  assert.equal(await page.evaluate("window.__sent.filter(message => message.kind === 'profile-record').length"), 0)
  const point = await page.evaluate("(() => { const rect = document.querySelector('#save').getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } })()")
  await page.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await page.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await new Promise(resolve => setTimeout(resolve, 250))
  const writes = await page.evaluate("window.__sent.filter(message => message.kind === 'profile-record')")
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].entries.map(entry => entry.value), ['person@example.test'])
  assert.equal(writes[0].entries.some(entry => entry.value === 'Ann'), false)
})


test('split javascript requests each record their confirmed profile values', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const html = '<form id="contact" onsubmit="return false"><input id="email" type="email"><input id="fullname" name="name"><button id="save" type="button">Save</button></form>'
    + '<script>document.querySelector("#save").addEventListener("click", () => { fetch("/email", { method: "POST", body: new URLSearchParams({ email: document.querySelector("#email").value }) }); fetch("/name", { method: "POST", body: new URLSearchParams({ name: document.querySelector("#fullname").value }) }) })</script>'
  const server = await import('node:http').then(({ createServer }) => createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(['/email', '/name'].includes(request.url) ? 'ok' : html) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`)
  await page.evaluate("document.querySelector('#email').focus()")
  await page.command('Input.insertText', { text: 'person@example.test' })
  await page.evaluate("document.querySelector('#fullname').focus()")
  await page.command('Input.insertText', { text: 'Person Name' })
  const point = await page.evaluate("(() => { const rect = document.querySelector('#save').getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } })()")
  await page.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await page.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await new Promise(resolve => setTimeout(resolve, 300))
  const values = await page.evaluate("window.__sent.filter(message => message.kind === 'profile-record').flatMap(message => message.entries.map(entry => entry.value))")
  assert.deepEqual(values.sort(), ['Person Name', 'person@example.test'])
})


test('numeric json telephone values enter profile history', { skip, timeout: 30000 }, async t => {
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const page = await chromiumPage(t)
  const html = '<form id="contact" onsubmit="return false"><input id="phone" type="tel"><button id="save" type="button">Save</button></form>'
    + '<script>document.querySelector("#save").addEventListener("click", () => { fetch("/save", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ phone: Number(document.querySelector("#phone").value) }) }) })</script>'
  const server = await import('node:http').then(({ createServer }) => createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end(request.url === '/save' ? 'ok' : html) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`window.__sent = []; window.__dshBrowserAutofill = payload => { window.__sent.push(JSON.parse(payload)) }; ${source}`)
  await page.evaluate("document.querySelector('#phone').focus()")
  await page.command('Input.insertText', { text: '5550100123' })
  const point = await page.evaluate("(() => { const rect = document.querySelector('#save').getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } })()")
  await page.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await page.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await new Promise(resolve => setTimeout(resolve, 250))
  const writes = await page.evaluate("window.__sent.filter(message => message.kind === 'profile-record')")
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].entries.map(entry => entry.value), ['5550100123'])
})
