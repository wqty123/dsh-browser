import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { promises as dns } from 'node:dns'
import { gzipSync } from 'node:zlib'
import { handleGuest, guestPath } from '../lib/host/guest-route.js'
import { GuestCookieJar } from '../lib/host/guest-cookie-jar.js'
import { GUEST_DOWNLOAD_PARAM, GUEST_ROUTE } from '../assets/browser-policy.mjs'

const nativeFetch = globalThis.fetch
const nativeLookup = dns.lookup
const forwarded = []
let upstream, proxy, proxyPort, proxyWriteHeads = 0
const proxyErrors = []
const policyMeta = '<meta http-equiv="Content-Security-Policy" content="font-src &#39;none&#39;">'
const compressedLargeHtml = '<html><head>' + policyMeta + '</head><body><a href="/raw">' + 'x'.repeat(4 * 1024 * 1024) + '</a></body></html>'

before(async () => {
  dns.lookup = async hostname => [{ address: hostname === 'dsh.example' ? '93.184.216.35' : '93.184.216.34', family: 4 }]
  upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (req.url === '/gzip-doc') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
      res.end(gzipSync('<html><body><a href="/raw">zip</a></body></html>'))
    } else if (req.url === '/gzip-large') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
      res.end(gzipSync(compressedLargeHtml))
    } else if (req.url === '/rich-doc') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
      res.end(gzipSync('<html><head><meta http-equiv="Content-Security-Policy" content="font-src &#39;none&#39;"><style>.x{background:url(/theme.png)}</style><link href="/x.css" integrity="sha256-x" crossorigin="use-credentials"></head><body><a href="/next" download="report.pdf">go</a><img src="/pic.png" srcset="/a.png 1x, /b.png 2x" style="background:url(/inline.png)"><script>if(location)go()</script></body></html>'))
    } else if (req.url === '/gzip.css') {
      res.writeHead(200, { 'content-type': 'text/css', 'content-encoding': 'gzip' })
      res.end(gzipSync('.logo{background:url(/img.png)}'))
    } else if (req.url === '/redirect') {
      res.writeHead(302, { location: '/gzip-doc' })
      res.end()
    } else if (req.url === '/large') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(compressedLargeHtml)
    } else if (req.url === '/html-fragment') {
      res.writeHead(200, { 'content-type': 'text/html-fragment' })
      res.end(policyMeta + '<b>literal markup</b>')
    } else if (req.url === '/legacy-download') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(Buffer.concat([Buffer.from('<html><body>caf'), Buffer.from([0xe9]), Buffer.from('</body></html>')]))
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ headers: req.headers, body: Buffer.concat(chunks).toString() }))
    }
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`
  globalThis.fetch = (target, options) => {
    forwarded.push({ target: String(target), headers: new Headers(options.headers) })
    const url = new URL(target)
    assert.equal(url.hostname, 'zip.example')
    if (url.pathname === '/fragment-fail') {
      let pulls = 0
      return new Response(new ReadableStream({
        pull(controller) {
          pulls++
          if (pulls <= 5) controller.enqueue(new Uint8Array(1024 * 1024))
          else controller.error(new Error('fragment upstream failed'))
        },
      }), { status: 200, headers: { 'content-type': 'text/html-fragment' } })
    }
    return nativeFetch(upstreamOrigin + url.pathname + url.search, { ...options, headers: options.headers })
  }
  proxy = createServer((req, res) => {
    const writeHead = res.writeHead.bind(res)
    res.writeHead = (...args) => { proxyWriteHeads++; return writeHead(...args) }
    void handleGuest(req, res, '', 'owner', new GuestCookieJar()).catch(error => { proxyErrors.push(error); res.destroy(error) })
  }).listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  proxyPort = proxy.address().port
})

after(async () => {
  globalThis.fetch = nativeFetch
  dns.lookup = nativeLookup
  await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => upstream.close(resolve))])
})

function call(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port: proxyPort, path, method, headers: { host: 'dsh.example:3102', ...headers } }, async res => {
      const chunks = []
      for await (const chunk of res) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      resolve({ status: res.statusCode, headers: res.headers, bytes, body: bytes.toString() })
    })
    req.on('error', reject)
    req.end(body)
  })
}

test('range requests stay identity-encoded so byte ranges remain valid', async () => {
  for (const name of ['range', 'if-range']) {
    const result = await call(guestPath('https://zip.example/echo'), { headers: { [name]: 'bytes=0-10', 'x-dsh-guest-sub': '1' } })
    assert.equal(result.status, 200)
    assert.equal(forwarded.at(-1).headers.get('accept-encoding'), 'identity')
    assert.equal(JSON.parse(result.body).headers[name], 'bytes=0-10')
  }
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

test('compressed CSS is decoded and rewritten through the same proxied references', async () => {
  const result = await call(guestPath('https://zip.example/gzip.css'), { headers: { 'sec-fetch-dest': 'style' } })
  assert.equal(result.status, 200)
  assert.equal(result.body, `.logo{background:url("${guestPath('https://zip.example/img.png')}")}`)
  assert.equal(result.headers['content-encoding'], undefined)
})

test('redirects, HEAD responses, raw HTML subrequests and uncompressed large HTML keep their established behavior', async () => {
  const redirect = await call(guestPath('https://zip.example/redirect'))
  assert.equal(redirect.status, 302)
  assert.ok(String(redirect.headers.location).startsWith(GUEST_ROUTE))
  assert.ok(String(redirect.headers.location).includes(encodeURIComponent('https://zip.example/gzip-doc')))
  const head = await call(guestPath('https://zip.example/gzip-doc'), { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.body, '')
  const subrequest = await call(guestPath('https://zip.example/gzip-doc'), { headers: { 'x-dsh-guest-sub': '1' } })
  assert.equal(subrequest.body, '<html><body><a href="/raw">zip</a></body></html>')
  const large = await call(guestPath('https://zip.example/large'))
  assert.equal(large.status, 200)
  assert.equal(large.body, compressedLargeHtml.replace(policyMeta, ''))
})

test('rich compressed HTML exercises link, srcset, style, download and raw-text rewriting branches', async () => {
  const result = await call(guestPath('https://zip.example/rich-doc'))
  assert.equal(result.status, 200)
  assert.equal(result.body.includes('<meta'), false)
  assert.equal(result.body.includes('integrity='), false)
  assert.match(result.body, /crossorigin="anonymous"/u)
  for (const path of ['/x.css', '/next', '/pic.png', '/a.png', '/b.png', '/inline.png', '/theme.png']) {
    assert.ok(result.body.includes(guestPath('https://zip.example' + path)), path)
  }
  assert.ok(result.body.includes(GUEST_DOWNLOAD_PARAM + '=report.pdf'))
  assert.match(result.body, /<script>if\(location\)go\(\)<\/script>/u)
})

test('POST bodies are buffered within the request limit and forwarded unchanged', async () => {
  const result = await call(guestPath('https://zip.example/echo'), { method: 'POST', body: 'x=1&y=2', headers: { 'x-dsh-guest-sub': '1' } })
  assert.equal(result.status, 200)
  assert.equal(JSON.parse(result.body).body, 'x=1&y=2')
})

test('HTML-like non-document types probed for challenges stay byte-for-byte literal', async () => {
  const result = await call(guestPath('https://zip.example/html-fragment'))
  assert.equal(result.status, 200)
  assert.equal(result.body, policyMeta + '<b>literal markup</b>')
})

test('a failed probed fragment stream closes the partial response instead of writing a second header block', async () => {
  proxyWriteHeads = 0
  proxyErrors.length = 0
  await new Promise(resolve => {
    const req = httpRequest({ hostname: '127.0.0.1', port: proxyPort, path: guestPath('https://zip.example/fragment-fail'), headers: { host: 'dsh.example:3102' } }, res => {
      res.on('data', () => {})
      res.on('error', () => resolve())
      res.on('close', () => resolve())
    })
    req.on('error', () => resolve())
    req.end()
  })
  assert.equal(proxyWriteHeads, 1)
  assert.equal(proxyErrors.length, 0)
})
