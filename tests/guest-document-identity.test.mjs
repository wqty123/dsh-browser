import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { promises as dns } from 'node:dns'
import { handleGuest, guestDocumentUrl, guestPath } from '../src/host/guest-route.ts'

process.env.DSH_BROWSER_BLOCK_RETRY_MS ??= '0'

const nativeFetch = globalThis.fetch
const nativeLookup = dns.lookup
let upstream, proxy, upstreamOrigin, proxyPort

before(async () => {
  dns.lookup = async hostname => [{ address: hostname === 'dsh.example' ? '93.184.216.35' : '93.184.216.34', family: 4 }]
  upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html><head><title>fixture</title></head><body><h1>fixture ' + req.url + '</h1></body></html>')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`
  globalThis.fetch = (target, options) => {
    const url = new URL(target)
    if (!['ordinary.example', 'victim.example'].includes(url.hostname)) throw new Error('unexpected upstream')
    return nativeFetch(upstreamOrigin + url.pathname + url.search, options)
  }
  proxy = createServer((req, res) => { void handleGuest(req, res, '', '') })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  proxyPort = proxy.address().port
})

after(async () => {
  globalThis.fetch = nativeFetch
  dns.lookup = nativeLookup
  proxy.close()
  upstream.close()
})

function call(path, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port: proxyPort, path,
      headers: { host: 'dsh.example:3102', ...headers } }, async res => {
      const chunks = []
      for await (const chunk of res) chunks.push(chunk)
      resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() })
    })
    req.on('error', reject)
    req.end()
  })
}
test('only genuine navigation loads mint a verifiable document identity', async () => {
  const navigation = { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' }
  const document = await call(guestPath('https://ordinary.example/login'), { headers: navigation })
  assert.equal(document.status, 200)
  const minted = document.body.match(/mintedDocumentId = "([^"]*)"/u)?.[1]
  assert.ok(minted, 'a navigation load embeds a server-minted document id')
  assert.equal(guestDocumentUrl(minted), 'https://ordinary.example/login')

  // The impersonation primitive: page script re-fetching another site's proxied HTML to harvest
  // a document id that verifies against that site. Fetch metadata is browser-controlled and
  // unforgeable from JavaScript, so the copy arrives as a cors subrequest and mints nothing.
  for (const headers of [
    { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' },
    { 'x-dsh-guest-sub': '1' },
    { 'sec-fetch-dest': 'iframe' },
  ]) {
    const copy = await call(guestPath('https://ordinary.example/login'), { headers })
    const harvested = copy.body.match(/mintedDocumentId = "([^"]*)"/u)?.[1]
    assert.ok(harvested === undefined || harvested === '' || guestDocumentUrl(harvested) === undefined,
      `no verifiable identity for non-navigation headers ${JSON.stringify(headers)}`)
  }
  assert.equal(guestDocumentUrl('forged-document-id'), undefined)
})

test('each navigation mints a distinct identity bound to the upstream URL actually served', async () => {
  const navigation = { headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' } }
  const first = (await call(guestPath('https://ordinary.example/login'), navigation)).body.match(/mintedDocumentId = "([^"]*)"/u)?.[1]
  const second = (await call(guestPath('https://ordinary.example/login'), navigation)).body.match(/mintedDocumentId = "([^"]*)"/u)?.[1]
  assert.ok(first && second && first !== second)
  assert.equal(guestDocumentUrl(first), 'https://ordinary.example/login')
  assert.equal(guestDocumentUrl(second), 'https://ordinary.example/login')
})

