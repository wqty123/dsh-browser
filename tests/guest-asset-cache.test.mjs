import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as dns } from 'node:dns'
import { createServer } from 'node:http'
import { computeStaticAssetTtlMs, GuestAssetCache } from '../src/host/guest-asset-cache.ts'
import { guestPath, handleGuest } from '../src/host/guest-route.ts'
import { GuestCookieJar } from '../src/host/guest-cookie-jar.ts'

async function withProxy(upstreamHandler, fn) {
  const originalFetch = globalThis.fetch
  const originalLookup = dns.lookup
  const upstreamCalls = []
  dns.lookup = async (host, options) => {
    const records = host === 'cdn.example' ? [{ address: '93.184.216.34', family: 4 }] : []
    return options?.all ? records : records[0]
  }
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    upstreamCalls.push({ url, headers: new Headers(init.headers) })
    return await upstreamHandler(new URL(url), init)
  }
  const cache = new GuestAssetCache({ maxBytes: 1024 * 1024 })
  const cookies = new GuestCookieJar()
  const server = createServer((req, res) => {
    void handleGuest(req, res, '', 'test-session', cookies, undefined, cache)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const call = async (path, headers = {}) => {
    const res = await originalFetch(`http://127.0.0.1:${port}${path}`, { headers, redirect: 'manual' })
    const body = await res.text()
    return { status: res.status, headers: res.headers, body }
  }
  try {
    await fn({ call, upstreamCalls, cache, cookies })
  } finally {
    globalThis.fetch = originalFetch
    dns.lookup = originalLookup
    await new Promise(resolve => server.close(resolve))
  }
}

test('GuestAssetCache evicts least-recently-used entries and respects TTL', () => {
  const cache = new GuestAssetCache({ maxBytes: 10, maxEntryBytes: 6 })
  assert.equal(cache.set('a', { status: 200, headers: [], body: Buffer.from('12345'), ttlMs: 1000 }, 100), true)
  assert.equal(cache.set('b', { status: 200, headers: [], body: Buffer.from('67890'), ttlMs: 1000 }, 100), true)
  assert.equal(cache.get('a', 200)?.body.toString(), '12345')
  assert.equal(cache.set('c', { status: 200, headers: [], body: Buffer.from('abcde'), ttlMs: 1000 }, 200), true)
  assert.equal(cache.get('b', 200), undefined)
  assert.equal(cache.get('a', 200)?.body.toString(), '12345')
  assert.equal(cache.get('a', 1200), undefined)
})

test('computeStaticAssetTtlMs rejects private, no-store, cookie-bearing, Set-Cookie and HTML responses', () => {
  const target = new URL('https://cdn.example/app.js')
  const base = {
    target,
    status: 200,
    requestHeaders: new Headers(),
    upstreamHeaders: new Headers({ 'cache-control': 'public, max-age=120' }),
    contentType: 'application/javascript',
    hasSetCookie: false,
  }
  assert.equal(computeStaticAssetTtlMs(base), 120_000)
  assert.equal(computeStaticAssetTtlMs({ ...base, hasSetCookie: true }), undefined)
  assert.equal(computeStaticAssetTtlMs({ ...base, requestHeaders: new Headers({ cookie: 'sid=1' }) }), undefined)
  assert.equal(computeStaticAssetTtlMs({ ...base, upstreamHeaders: new Headers({ 'cache-control': 'private, max-age=60' }) }), undefined)
  assert.equal(computeStaticAssetTtlMs({ ...base, upstreamHeaders: new Headers({ 'cache-control': 'no-store' }) }), undefined)
  assert.equal(computeStaticAssetTtlMs({ ...base, upstreamHeaders: new Headers({ 'cache-control': 'no-cache' }) }), undefined)
  assert.equal(computeStaticAssetTtlMs({ ...base, upstreamHeaders: new Headers({ 'cache-control': 'max-age=0' }) }), undefined)
  assert.equal(computeStaticAssetTtlMs({ ...base, upstreamHeaders: new Headers({ vary: 'Cookie' }) }), undefined)
  assert.equal(computeStaticAssetTtlMs({ ...base, contentType: 'text/html; charset=utf-8' }), undefined)
})

test('public rewritten JS is cached across access-token rotations and reports Server-Timing', async () => {
  await withProxy(async () => new Response('window.location.href="/next"', {
    status: 200,
    headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=300' },
  }), async ({ call, upstreamCalls }) => {
    const first = await call(guestPath('https://cdn.example/bundle.js', 'tok-a'), { 'sec-fetch-dest': 'script' })
    assert.equal(first.status, 200)
    assert.equal(first.body, '__dshGuestLocation.href="/next"')
    assert.match(first.headers.get('server-timing') ?? '', /cache;desc="miss"/)
    assert.match(first.headers.get('server-timing') ?? '', /upstream;dur=/)
    assert.match(first.headers.get('server-timing') ?? '', /rewrite;dur=/)

    const second = await call(guestPath('https://cdn.example/bundle.js', 'tok-b'), { 'sec-fetch-dest': 'script' })
    assert.equal(second.status, 200)
    assert.equal(second.body, '__dshGuestLocation.href="/next"')
    assert.equal(second.headers.get('server-timing'), 'cache;desc="hit"')
    assert.equal(upstreamCalls.length, 1)
  })
})

test('public rewritten CSS caches per access-token so tokens never bleed across sessions', async () => {
  await withProxy(async () => new Response('a{background:url(/bg.png)}', {
    status: 200,
    headers: { 'content-type': 'text/css', 'cache-control': 'public, max-age=300' },
  }), async ({ call, upstreamCalls }) => {
    const first = await call(guestPath('https://cdn.example/site.css', 'tok-1'), { 'sec-fetch-dest': 'style' })
    assert.equal(first.status, 200)
    assert.ok(first.body.includes('access-token=tok-1'))
    assert.match(first.headers.get('server-timing') ?? '', /cache;desc="miss"/)

    const hit = await call(guestPath('https://cdn.example/site.css', 'tok-1'), { 'sec-fetch-dest': 'style' })
    assert.equal(hit.headers.get('server-timing'), 'cache;desc="hit"')
    assert.equal(upstreamCalls.length, 1)

    const otherToken = await call(guestPath('https://cdn.example/site.css', 'tok-2'), { 'sec-fetch-dest': 'style' })
    assert.ok(otherToken.body.includes('access-token=tok-2'))
    assert.match(otherToken.headers.get('server-timing') ?? '', /cache;desc="miss"/)
    assert.equal(upstreamCalls.length, 2)
  })
})

test('cookie-bearing or private subresources bypass cache completely', async () => {
  await withProxy(async url => {
    if (url.pathname === '/private.js') {
      return new Response('console.log(1)', {
        status: 200,
        headers: { 'content-type': 'application/javascript', 'cache-control': 'private, max-age=300' },
      })
    }
    return new Response('console.log(2)', {
      status: 200,
      headers: { 'content-type': 'application/javascript', 'set-cookie': 'sid=abc; Path=/', 'cache-control': 'public, max-age=300' },
    })
  }, async ({ call, upstreamCalls }) => {
    await call(guestPath('https://cdn.example/private.js', 'tok'), { 'sec-fetch-dest': 'script' })
    await call(guestPath('https://cdn.example/private.js', 'tok'), { 'sec-fetch-dest': 'script' })
    assert.equal(upstreamCalls.length, 2)

    await call(guestPath('https://cdn.example/setcookie.js', 'tok'), { 'sec-fetch-dest': 'script' })
    await call(guestPath('https://cdn.example/setcookie.js', 'tok'), { 'sec-fetch-dest': 'script' })
    assert.equal(upstreamCalls.length, 4)
  })
})
