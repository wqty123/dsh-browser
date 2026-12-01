import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GuestCookieJar } from '../src/browser-electron/guest-cookie-jar.ts'
import { peekLocalGuestCookies } from '../src/browser-electron/guest-cookie-store.ts'
import { handleCookieStatusRequest } from '../src/browser-electron/cookie-status-route.ts'

async function call(jar, origin, headers = {}, inspectCarrier) {
  const server = createServer((req, res) => void handleCookieStatusRequest(req, res, () => jar, inspectCarrier))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    const response = await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: address.port, path: '/dsh-builtin-browser/cookie-status?origin=' + encodeURIComponent(origin),
        headers: { 'user-agent': 'Mozilla/5.0 test', 'accept-language': 'en', ...headers },
      }, resolve)
      req.end()
      req.on('error', reject)
    })
    let body = ''
    for await (const chunk of response) body += chunk
    return { status: response.statusCode, body, json: JSON.parse(body) }
  } finally {
    server.close()
    await once(server, 'close')
  }
}

test('cookie status reports counts and state without cookie names or values', async () => {
  const jar = new GuestCookieJar()
  const url = new URL('https://example.com/')
  jar.setCookies(url, ['sensitive-name=secret-value; Path=/', 'persisted=one; Secure; HttpOnly; Max-Age=3600; Path=/account'])
  const result = await call(jar, 'https://example.com')
  assert.equal(result.status, 200)
  assert.deepEqual({ ...result.json.status, nearestExpiry: undefined }, {
    state: 'cookie-present', applicable: 2, matching: 1, expired: 0, session: 1, persistent: 1, secure: 1, secureBlocked: 0, pathBlocked: 1, sameSiteStrict: 0, sameSiteLax: 0, nearestExpiry: undefined,
  })
  assert.equal(typeof result.json.status.nearestExpiry, 'number')
  assert.equal(result.json.scope, 'sidebar-web-guest')
  assert.equal(result.body.includes('sensitive-name'), false)
  assert.equal(result.body.includes('secret-value'), false)
})

test('expired cookies remain diagnosable in memory but are never sent', async t => {
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)
  const jar = new GuestCookieJar()
  jar.setCookies(new URL('https://example.com/'), ['expired-name=expired-value; Max-Age=1; Path=/'])
  now += 2_000
  const url = new URL('https://example.com/')
  assert.equal(jar.getCookieHeader(url), undefined)
  const result = await call(jar, 'https://example.com')
  assert.equal(result.status, 200)
  assert.equal(result.json.status.state, 'cookie-expired')
  assert.equal(result.json.status.expired, 1)
  assert.equal(result.body.includes('expired-name'), false)
  assert.equal(jar.getCookieHeader(url), undefined)
})


test('cookie status preserves the entered page path for scoped-cookie diagnosis', async () => {
  const jar = new GuestCookieJar()
  jar.setCookies(new URL('https://example.com/account/login'), ['account=one; Path=/account; Max-Age=3600'])
  const result = await call(jar, 'https://example.com/account/login')
  assert.equal(result.status, 200)
  assert.equal(result.json.url, 'https://example.com/account/login')
  assert.equal(result.json.status.matching, 1)
  assert.equal(result.json.status.pathBlocked, 0)
  assert.equal(result.json.assessment.state, 'cookies-sendable')
})

test('cookie status rejects invalid origins and forwarded callers', async () => {
  const jar = new GuestCookieJar()
  assert.equal((await call(jar, 'not-a-url')).status, 400)
  assert.equal((await call(jar, 'https://example.com', { forwarded: 'for=203.0.113.1' })).status, 403)
  assert.equal((await call(jar, 'https://example.com', { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await call(jar, 'https://example.com', { 'sec-fetch-site': 'same-site' })).status, 403)
})

test('cookie status includes active-carrier metadata and cross-carrier mismatch without cookie values', async () => {
  const jar = new GuestCookieJar()
  jar.setCookies(new URL('https://example.com/'), ['sensitive-name=secret-value; Path=/'])
  const result = await call(jar, 'https://example.com', {}, async origin => {
    assert.equal(origin, 'https://example.com/')
    return {
      coverage: 'browser-context',
      state: 'cookie-none',
      status: { state: 'cookie-none', applicable: 0, matching: 0, expired: 0, session: 0, persistent: 0, secure: 0, secureBlocked: 0, pathBlocked: 0, sameSiteStrict: 0, sameSiteLax: 0 },
    }
  })
  assert.equal(result.status, 200)
  assert.equal(result.json.carrier.scope, 'active-browser-carrier')
  assert.equal(result.json.carrier.state, 'cookie-none')
  assert.equal(result.json.comparison, 'carrier-mismatch')
  assert.equal(result.json.assessment.state, 'carrier-mismatch')
  assert.equal(result.json.assessment.limitation, 'server-session-validity-not-provable')
  assert.equal(result.body.includes('sensitive-name'), false)
  assert.equal(result.body.includes('secret-value'), false)
})
test('cookie status does not infer carrier mismatch from page-url-limited inspection', async () => {
  const jar = new GuestCookieJar()
  jar.setCookies(new URL('https://example.com/'), ['sensitive-name=secret-value; Path=/'])
  const result = await call(jar, 'https://example.com', {}, async () => ({
    coverage: 'page-url',
    state: 'cookie-none',
    status: { state: 'cookie-none', applicable: 0, matching: 0, expired: 0, session: 0, persistent: 0, secure: 0, secureBlocked: 0, pathBlocked: 0, sameSiteStrict: 0, sameSiteLax: 0 },
  }))
  assert.equal(result.status, 200)
  assert.equal(result.json.carrier.coverage, 'page-url')
  assert.equal(result.json.comparison, undefined)
  assert.equal(result.json.assessment.state, 'cookies-sendable')
  assert.equal(result.json.assessment.limitation, 'server-session-validity-not-provable')
})


test('cookie status reports when the active carrier has no live page', async () => {
  const jar = new GuestCookieJar()
  const result = await call(jar, 'https://example.com', {}, async () => ({
    state: 'carrier-session-required', detail: 'open a page first',
  }))
  assert.equal(result.status, 200)
  assert.equal(result.json.carrier.state, 'carrier-session-required')
  assert.equal(result.json.comparison, undefined)
})


test('metadata-only inspection does not create or rewrite the cookie file', t => {
  const home = mkdtempSync(join(tmpdir(), 'cookie-status-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous })
  const file = join(home, 'dsh-builtin-browser-host', 'web-cookies', 'cookies.json')

  assert.equal(peekLocalGuestCookies().inspect(new URL('https://example.com/')).state, 'cookie-none')
  assert.equal(existsSync(file), false)

  mkdirSync(join(home, 'dsh-builtin-browser-host', 'web-cookies'), { recursive: true })
  writeFileSync(file, '{broken json')
  assert.equal(peekLocalGuestCookies().inspect(new URL('https://example.com/')).state, 'cookie-none')
  assert.equal(readFileSync(file, 'utf8'), '{broken json')
})


test('reissuing an expired cookie gives it a new creation order', t => {
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)
  const jar = new GuestCookieJar()
  const url = new URL('https://www.example.com/')
  jar.setCookies(url, ['SESSION=reissued; Max-Age=1; Path=/'])
  now += 2_000
  jar.setCookies(url, ['SESSION=older; Domain=example.com; Max-Age=3600; Path=/'])
  jar.setCookies(url, ['SESSION=reissued; Max-Age=3600; Path=/'])
  assert.equal(jar.getCookieHeader(url), 'SESSION=older; SESSION=reissued')
})
