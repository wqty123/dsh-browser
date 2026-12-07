import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { promises as dns } from 'node:dns'
import { gzipSync } from 'node:zlib'
import { handleGuest, guestPath } from '../src/host/guest-route.ts'
import { GuestCookieJar } from '../src/host/guest-cookie-jar.ts'
import { GUEST_DOWNLOAD_PARAM, GUEST_ROUTE } from '../assets/browser-policy.mjs'

const nativeFetch = globalThis.fetch
const nativeLookup = dns.lookup
const forwarded = []
let upstream, proxy, proxyPort
const policyMeta = '<meta http-equiv="Content-Security-Policy" content="font-src &#39;none&#39;">'
const compressedLargeHtml = '<html><head>' + policyMeta + '</head><body><a href="/raw">' + 'x'.repeat(4 * 1024 * 1024) + '</a></body></html>'

before(async () => {
  dns.lookup = async hostname => [{ address: hostname === 'dsh.example' ? '93.184.216.35' : '93.184.216.34', family: 4 }]
  upstream = createServer((req, res) => {
    if (req.url === '/gzip-doc') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
      res.end(gzipSync('<html><body><a href="/raw">zip</a></body></html>'))
    } else if (req.url === '/gzip-large') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
      res.end(gzipSync(compressedLargeHtml))
    } else if (req.url === '/legacy-download') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(Buffer.concat([Buffer.from('<html><body>caf'), Buffer.from([0xe9]), Buffer.from('</body></html>')]))
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ headers: req.headers }))
    }
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`
  globalThis.fetch = (target, options) => {
    forwarded.push({ target: String(target), headers: new Headers(options.headers) })
    const url = new URL(target)
    assert.equal(url.hostname, 'zip.example')
    return nativeFetch(upstreamOrigin + url.pathname + url.search, { ...options, headers: options.headers })
  }
  proxy = createServer((req, res) => {
    void handleGuest(req, res, '', 'owner', new GuestCookieJar()).catch(error => res.destroy(error))
  }).listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  proxyPort = proxy.address().port
})

after(async () => {
  globalThis.fetch = nativeFetch
  dns.lookup = nativeLookup
  await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => upstream.close(resolve))])
})

function call(path, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port: proxyPort, path, headers: { host: 'dsh.example:3102', ...headers } }, async res => {
      const chunks = []
      for await (const chunk of res) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      resolve({ status: res.statusCode, headers: res.headers, bytes, body: bytes.toString() })
    })
    req.on('error', reject)
    req.end()
  })
}

test('range requests stay identity-encoded so byte ranges remain valid', async () => {
  const result = await call(guestPath('https://zip.example/echo'), { headers: { range: 'bytes=0-10', 'x-dsh-guest-sub': '1' } })
  assert.equal(result.status, 200)
  assert.equal(forwarded.at(-1).headers.get('accept-encoding'), 'identity')
  assert.equal(JSON.parse(result.body).headers.range, 'bytes=0-10')
})

test('small compressed HTML is decoded once and rewritten', async () => {
  const result = await call(guestPath('https://zip.example/gzip-doc'))
  assert.equal(result.status, 200)
  assert.ok(result.body.includes(guestPath('https://zip.example/raw')))
  assert.match(result.body, /dsh-guest-runtime/u)
  assert.equal(result.headers['content-encoding'], undefined)
})

test('compressed HTML over the rewrite limit passes through instead of being rewritten', async () => {
  const result = await call(guestPath('https://zip.example/gzip-large'))
  assert.equal(result.status, 200)
  assert.equal(result.body, compressedLargeHtml.replace(policyMeta, ''))
  assert.equal(result.body.includes('<meta'), false)
  assert.equal(result.body.includes(GUEST_ROUTE), false)
  assert.equal(result.body.includes('dsh-guest-runtime'), false)
})

test('a probed HTML download preserves non-UTF-8 bytes exactly', async () => {
  const result = await call(guestPath('https://zip.example/legacy-download') + `&${GUEST_DOWNLOAD_PARAM}=legacy.html`)
  assert.equal(result.status, 200)
  assert.deepEqual(result.bytes, Buffer.concat([Buffer.from('<html><body>caf'), Buffer.from([0xe9]), Buffer.from('</body></html>')]))
  assert.match(result.headers['content-disposition'], /legacy\.html/u)
})
