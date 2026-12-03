import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chromiumPage } from './fixtures/chromium-page.mjs'
import { fillLoginScript } from '../src/browser-electron/fill-login-script.ts'

const skip = process.env.DSH_TEST_CHROME ? false : 'DSH_TEST_CHROME not set'
const secret = 'fill-script-canary-7c31'

async function site(t, html) {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(html)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.close(); server.closeAllConnections?.(); await once(server, 'close') })
  const port = server.address().port
  return { url: `http://127.0.0.1:${port}/login`, origin: `http://127.0.0.1:${port}`, port }
}

async function evaluateFill(t, html, expectedOrigin) {
  const target = await site(t, html)
  const page = await chromiumPage(t)
  await page.navigate(target.url)
  const result = await page.evaluate(fillLoginScript('alice@example.test', secret, expectedOrigin ?? target.origin))
  return { page, result, target }
}

const form = action => `<!doctype html><form ${action ? `action="${action}"` : ''}><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Sign in</button></form>`

test('fill script fills exact-origin login controls through input and change events without submitting', { skip, timeout: 30000 }, async t => {
  const { page, result } = await evaluateFill(t, `<!doctype html><script>window.events=[];window.submitted=false</script><form onsubmit="window.submitted=true;return false"><input name="username" autocomplete="username" oninput="events.push('u:'+this.value)" onchange="events.push('uc')"><input name="password" type="password" autocomplete="current-password" oninput="events.push('p:'+this.value)" onchange="events.push('pc')"><button>Sign in</button></form>`)
  assert.deepEqual(result, { filled: 2, username: true, password: true, submitted: false })
  assert.equal(JSON.stringify(result).includes(secret), false)
  assert.deepEqual(await page.evaluate('window.events'), ['u:alice@example.test', 'uc', `p:${secret}`, 'pc'])
  assert.equal(await page.evaluate('window.submitted'), false)
})

test('fill script refuses host, port and scheme origin mismatches', { skip, timeout: 30000 }, async t => {
  const target = await site(t, form())
  const page = await chromiumPage(t)
  await page.navigate(target.url)
  for (const expected of [`http://localhost:${target.port}`, `http://127.0.0.1:${target.port + 1}`, `https://127.0.0.1:${target.port}`]) {
    assert.deepEqual(await page.evaluate(fillLoginScript('alice', secret, expected)), { filled: 0, reason: 'origin-changed' })
  }
  assert.equal(await page.evaluate('document.querySelector("input[type=password]").value'), '')
})

test('fill script refuses cross-origin form actions and cross-origin submit overrides', { skip, timeout: 30000 }, async t => {
  for (const html of [form('http://example.test/collect'), `<!doctype html><form><input name="username"><input type="password"><button formaction="http://example.test/collect">Sign in</button></form>`]) {
    const { result } = await evaluateFill(t, html)
    assert.deepEqual(result, { filled: 0, reason: 'cross-origin-form-action' })
  }
})

test('fill script refuses disjoint password forms and does not enter iframes', { skip, timeout: 30000 }, async t => {
  const multiple = `<!doctype html><form><input type="password"></form><form><input type="password"></form>`
  assert.deepEqual((await evaluateFill(t, multiple)).result, { filled: 0, reason: 'multiple-password-forms' })
  const framed = `<!doctype html><iframe srcdoc="${form().replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`
  assert.deepEqual((await evaluateFill(t, framed)).result, { filled: 0, reason: 'password-field-not-found' })
})

test('fill script uses the native input setter so value trackers observe controlled inputs', { skip, timeout: 30000 }, async t => {
  const html = `<!doctype html><form><input name="username"><input id="password" type="password"></form><script>
    const input = document.getElementById('password')
    let seen = ''
    input.addEventListener('input', () => { seen = input.value })
    Object.defineProperty(window, 'controlledValue', { get: () => seen })
  </script>`
  const { page, result } = await evaluateFill(t, html)
  assert.equal(result.filled, 2)
  assert.equal(await page.evaluate('window.controlledValue'), secret)
})
