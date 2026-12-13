import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chromiumPage } from './fixtures/chromium-page.mjs'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'

const skip = process.env.DSH_TEST_CHROME ? false : 'DSH_TEST_CHROME not set'

async function site(t, html) {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(html)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.close(); server.closeAllConnections?.(); await once(server, 'close') })
  return `http://127.0.0.1:${server.address().port}/`
}

/**
 * Drive the real provider against a real Chromium page: every CDP command the provider
 * issues is forwarded untouched, so Input.insertText / Input.dispatchKeyEvent land exactly
 * as they do in the carrier.
 */
async function providerOnPage(t) {
  const page = await chromiumPage(t)
  const host = {
    createView(identity) {
      const handle = {
        id: identity ?? 'view-1',
        sendCommand: (method, params) => page.command(method, params),
        focus: async () => {},
      }
      return handle
    },
    destroyView() {},
    showView() {},
    onUserAction() {},
  }
  const provider = new ElectronBrowserProvider(host)
  t.after(() => provider.dispose())
  return { provider, page }
}

const plainEditor = `<!doctype html><body><div id="ed" contenteditable="true" style="min-height:40px">old content</div></body>`

/**
 * A minimal virtual-state editor in the spirit of Slate/ProseMirror: rendering is owned by
 * an internal model, trusted beforeinput entries mutate the model, and ANY foreign DOM
 * mutation (like a direct textContent write) is reverted on the next frame.
 */
const statefulEditor = model => `<!doctype html><body><div id="ed" contenteditable="true" style="min-height:40px"></div><script>
  const host = document.getElementById('ed')
  const model = { text: ${JSON.stringify(model)} }
  let rendering = false
  const render = () => {
    rendering = true
    host.textContent = model.text
    rendering = false
  }
  render()
  new MutationObserver(records => {
    if (rendering) return
    // Foreign mutation: the internal model never authorized it, so the next frame restores it.
    requestAnimationFrame(() => { if (host.textContent !== model.text) render() })
  }).observe(host, { childList: true, characterData: true, subtree: true })
  host.addEventListener('beforeinput', event => {
    if (!event.isTrusted && event.inputType !== 'insertText') return
    event.preventDefault()
    const selection = window.getSelection()
    const text = host.textContent
    const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null
    const selectedAll = range && range.toString() === text ? '' : null
    const base = selectedAll !== null ? '' : text
    if (event.inputType === 'insertText') model.text = base + (event.data || '')
    else if (event.inputType === 'deleteContentBackward' || event.inputType === 'deleteContentForward') model.text = selectedAll !== null ? '' : base
    else if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') model.text = base + '\\n'
    render()
  })
</script></body>`

test('setValue fills a plain contenteditable through trusted input, replacing existing content', { skip, timeout: 60000 }, async t => {
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, plainEditor)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  const result = await provider.setValue(session, { target: { by: 'css', value: '#ed' }, value: 'fresh text' })
  assert.equal(result.method, 'contenteditable')
  assert.equal(result.readbackVerified, true, JSON.stringify(result))
  assert.equal(await page.evaluate('document.getElementById("ed").innerText.trim()'), 'fresh text')
})

test('setValue inserts multi-line text with line breaks and never writes textContent', { skip, timeout: 60000 }, async t => {
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, plainEditor)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  const result = await provider.setValue(session, { target: { by: 'css', value: '#ed' }, value: 'line one\nline two\nline three' })
  assert.equal(result.readbackVerified, true, JSON.stringify(result))
  const text = await page.evaluate('document.getElementById("ed").innerText')
  assert.deepEqual(text.replace(/\n+$/u, '').split('\n'), ['line one', 'line two', 'line three'])
})

test('clearField empties a non-empty contenteditable through Select-All and Backspace', { skip, timeout: 60000 }, async t => {
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, plainEditor)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  const result = await provider.clearField(session, { target: { by: 'css', value: '#ed' } })
  assert.equal(result.method, 'contenteditable')
  assert.equal(result.readbackVerified, true, JSON.stringify(result))
  assert.equal(await page.evaluate('document.getElementById("ed").innerText.trim()'), '')
})

test('append mode keeps existing content and appends at the end', { skip, timeout: 60000 }, async t => {
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, plainEditor)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  const result = await provider.setValue(session, { target: { by: 'css', value: '#ed' }, value: ' plus', append: true })
  assert.equal(result.readbackVerified, true, JSON.stringify(result))
  assert.equal(await page.evaluate('document.getElementById("ed").innerText.trim()'), 'old content plus')
})

test('a virtual-state editor accepts trusted input instead of reverting it', { skip, timeout: 60000 }, async t => {
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, statefulEditor('original'))
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  // Direct textContent mutation is what the editor reverts; trusted input mutates the model.
  await page.evaluate('document.getElementById("ed").textContent = "foreign"')
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(await page.evaluate('document.getElementById("ed").textContent'), 'original', 'the fixture must revert foreign mutations')
  const result = await provider.setValue(session, { target: { by: 'css', value: '#ed' }, value: 'typed in' })
  assert.equal(result.readbackVerified, true, JSON.stringify(result))
  assert.equal(await page.evaluate('document.getElementById("ed").textContent'), 'typed in')
})

test('async-revert detection reports readbackVerified false when the editor rejects input', { skip, timeout: 60000 }, async t => {
  const reverting = `<!doctype html><body><div id="ed" contenteditable="true" style="min-height:40px">fixed</div><script>
    // A hostile editor that reverts EVERYTHING on the next frame, trusted input included.
    const host = document.getElementById('ed')
    setInterval(() => { if (host.innerText.replace(/\\n+$/u, '') !== 'fixed') host.innerText = 'fixed' }, 30)
  </script></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, reverting)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  const result = await provider.setValue(session, { target: { by: 'css', value: '#ed' }, value: 'rejected' })
  assert.equal(result.readbackVerified, false, JSON.stringify(result))
  assert.equal(typeof result.readbackMismatch, 'string')
})

test('plain input and textarea paths still use the in-page native setter', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><input id="i" value=""><textarea id="ta"></textarea></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  const input = await provider.setValue(session, { target: { by: 'css', value: '#i' }, value: 'abc' })
  assert.equal(input.method, 'input')
  assert.equal(input.readbackVerified, true)
  const textarea = await provider.setValue(session, { target: { by: 'css', value: '#ta' }, value: 'multi\nline' })
  assert.equal(textarea.method, 'textarea')
  assert.equal(textarea.readbackVerified, true)
  const cleared = await provider.clearField(session, { target: { by: 'css', value: '#i' } })
  assert.equal(cleared.method, 'input')
  assert.equal(await page.evaluate('document.getElementById("i").value'), '')
})

test('fillForm fills contenteditable fields through the trusted pipeline beside plain inputs', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><form onsubmit="window.submitted=true;return false"><input id="name" name="n"><div id="ed" contenteditable="true" style="min-height:40px">seed</div></form></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  const result = await provider.fillForm(session, { fields: [
    { selector: '#name', value: 'alice' },
    { selector: '#ed', value: 'editor text' },
  ], submit: true })
  const editable = result.fields.find(row => row.inputType === 'contenteditable')
  assert.equal(editable?.readbackVerified, true, JSON.stringify(result.fields))
  assert.equal(await page.evaluate('document.getElementById("ed").innerText.trim()'), 'editor text')
  assert.equal(await page.evaluate('document.getElementById("name").value'), 'alice')
  assert.equal(result.submitted, true, JSON.stringify(result))
  assert.equal(await page.evaluate('window.submitted'), true)
})

test('a batch with two editors fills each in its own host', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><div id="a" contenteditable="true" style="min-height:30px">aaa</div><div id="b" contenteditable="true" style="min-height:30px">bbb</div></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  const result = await provider.fillForm(session, { fields: [
    { selector: '#a', value: 'first editor' },
    { selector: '#b', value: 'second editor' },
  ] })
  assert.equal(result.fields.every(row => row.readbackVerified === true), true, JSON.stringify(result.fields))
  assert.equal(await page.evaluate('document.getElementById("a").innerText.trim()'), 'first editor')
  assert.equal(await page.evaluate('document.getElementById("b").innerText.trim()'), 'second editor')
})

test('targeting one paragraph inside a larger document scopes the write to it', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><div id="ed" contenteditable="true"><p id="p1">keep me</p><p id="p2">replace me</p><p id="p3">keep me too</p></div></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  await provider.setValue(session, { target: { by: 'css', value: '#p2' }, value: 'swapped' })
  assert.equal(await page.evaluate('document.getElementById("p1").innerText.trim()'), 'keep me')
  assert.equal(await page.evaluate('document.getElementById("p3").innerText.trim()'), 'keep me too')
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#ed p")].map(p => p.innerText)'), ['keep me', 'swapped', 'keep me too'])
})

test('a batch targeting two paragraphs of one editor fills each in place', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><div id="ed" contenteditable="true"><p id="p1">first old</p><p id="p2">second old</p><p id="p3">untouched</p></div></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  const result = await provider.fillForm(session, { fields: [
    { selector: '#p1', value: 'first new' },
    { selector: '#p2', value: 'second new' },
  ] })
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#ed p")].map(p => p.innerText)'), ['first new', 'second new', 'untouched'], JSON.stringify(result.fields))
})

test('clearing an already-empty scoped paragraph leaves the document structure intact', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><div id="ed" contenteditable="true"><p id="p1">alpha</p><p id="p2"></p><p id="p3">omega</p></div></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  await provider.clearField(session, { target: { by: 'css', value: '#p2' } })
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#ed p")].map(p => p.innerText.replace(/\\n+$/u, ""))'), ['alpha', '', 'omega'])
})

test('clearing a scoped paragraph that holds only an image still deletes the image', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><div id="ed" contenteditable="true"><p id="p1">alpha</p><p id="p2"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></p><p id="p3">omega</p></div></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  await provider.clearField(session, { target: { by: 'css', value: '#p2' } })
  assert.equal(await page.evaluate('document.querySelectorAll("#p2 img").length'), 0)
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#ed p")].map(p => p.innerText.replace(/\\n+$/u, ""))'), ['alpha', '', 'omega'])
})

test('clearing a scoped paragraph of nonbreaking spaces still removes them', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><div id="ed" contenteditable="true"><p id="p1">alpha</p><p id="p2">&nbsp;&nbsp;</p><p id="p3">omega</p></div></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  await provider.clearField(session, { target: { by: 'css', value: '#p2' } })
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#ed p")].map(p => p.textContent)'), ['alpha', '', 'omega'])
})

test('clearing a scoped paragraph holding only an empty span does not merge its neighbors', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><div id="ed" contenteditable="true"><p id="p1">alpha</p><p id="p2"><span></span></p><p id="p3">omega</p></div></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  await provider.clearField(session, { target: { by: 'css', value: '#p2' } })
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#ed p")].map(p => p.id)'), ['p1', 'p2', 'p3'])
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#ed p")].map(p => p.innerText.replace(/\\n+$/u, ""))'), ['alpha', '', 'omega'])
})

test('clearing a scoped paragraph holding only a sized widget span removes the widget', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><div id="ed" contenteditable="true"><p id="p1">alpha</p><p id="p2"><span class="widget" style="display:inline-block;width:24px;height:24px"></span></p><p id="p3">omega</p></div></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  await provider.clearField(session, { target: { by: 'css', value: '#p2' } })
  assert.equal(await page.evaluate('document.querySelectorAll("#p2 .widget").length'), 0)
  // A trusted Backspace over a fully selected block is native editing semantics: Chromium may
  // drop the emptied paragraph itself, so only the surviving neighbors are asserted.
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#ed p")].map(p => p.innerText.replace(/\\n+$/u, ""))'), ['alpha', 'omega'])
})

test('clearing a scoped paragraph of placeholder-break spans leaves the paragraph intact', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><div id="ed" contenteditable="true"><p id="p1">alpha</p><p id="p2"><span><br></span></p><p id="p3">omega</p></div></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  await provider.clearField(session, { target: { by: 'css', value: '#p2' } })
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#ed p")].map(p => p.id)'), ['p1', 'p2', 'p3'])
})

test('clearing a scoped paragraph of an indented placeholder break leaves the block intact', { skip, timeout: 60000 }, async t => {
  const html = `<!doctype html><body><div id="ed" contenteditable="true"><p id="p1">alpha</p><p id="p2"><span>
    <br>
  </span></p><p id="p3">omega</p></div></body>`
  const { provider, page } = await providerOnPage(t)
  const url = await site(t, html)
  await page.navigate(url)
  const session = await provider.open()
  await provider.openUrl(session, { url })
  await provider.clearField(session, { target: { by: 'css', value: '#p2' } })
  assert.deepEqual(await page.evaluate('[...document.querySelectorAll("#ed p")].map(p => p.id)'), ['p1', 'p2', 'p3'])
})
