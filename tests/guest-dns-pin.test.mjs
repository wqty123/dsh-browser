import { test } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import net from 'node:net'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { fetchGuestResource, guestPath, handleGuest } from '../src/host/guest-route.ts'
import { GuestCookieJar } from '../src/host/guest-cookie-jar.ts'

// The vetting lookup answers a public address; every later lookup of the name answers loopback.
async function rebinding(t) {
  let hits = 0
  const loopback = createServer((_request, response) => { hits++; response.end('internal') })
  loopback.listen(0, '127.0.0.1')
  await once(loopback, 'listening')
  const checks = []
  const { lookup } = dns
  const promised = dns.promises.lookup
  dns.promises.lookup = async hostname => { checks.push(hostname); return [{ address: '192.0.2.10', family: 4 }] }
  dns.lookup = (_hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {} }
    if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }])
    else callback(null, '127.0.0.1', 4)
  }
  t.after(() => { dns.lookup = lookup; dns.promises.lookup = promised; loopback.closeAllConnections(); loopback.close() })
  return { url: `http://rebind.test:${loopback.address().port}/a.png`, hits: () => hits, checks }
}

test('a quoted image whose name rebinds to loopback after the check never reaches loopback', async t => {
  const target = await rebinding(t)
  await assert.rejects(fetchGuestResource(target.url, { maxBytes: 1024, signal: AbortSignal.timeout(1000) }))
  assert.deepEqual(target.checks, ['rebind.test'])
  assert.equal(target.hits(), 0)
})

test('a guest request whose name rebinds to loopback after the check never reaches loopback', async t => {
  const target = await rebinding(t)
  const proxy = createServer((request, response) => {
    void handleGuest(request, response, '', 'owner', new GuestCookieJar()).catch(error => response.destroy(error))
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => { proxy.closeAllConnections(); proxy.close() })
  const client = httpRequest({ port: proxy.address().port, path: guestPath(target.url), headers: { host: 'dsh.example:3102', 'x-dsh-guest-sub': '1' } })
  client.on('error', () => {})
  client.end()
  await delay(1000)
  client.destroy()
  assert.ok(target.checks.includes('rebind.test'))
  assert.equal(target.hits(), 0)
})

test('the pinned undici agent reuses one real keep-alive upstream connection', async t => {
  const upstream = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'keep-alive' })
    response.end(request.url === '/one.png' ? 'one' : 'two')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const remotePorts = []
  upstream.on('connection', socket => remotePorts.push(socket.remotePort))
  const host = `reuse-${randomUUID()}.test`
  const promised = dns.promises.lookup
  const originalConnect = net.connect
  const pinnedLookups = []
  let vettingLookups = 0
  dns.promises.lookup = async () => { vettingLookups++; return [{ address: '192.0.2.10', family: 4 }] }
  net.connect = function (...args) {
    const options = args[0]
    if (typeof options === 'object' && options !== null && options.host === host && typeof options.lookup === 'function') {
      const pinnedLookup = options.lookup
      options.lookup = (hostname, lookupOptions, callback) => {
        const done = typeof lookupOptions === 'function' ? lookupOptions : callback
        const all = typeof lookupOptions === 'object' && lookupOptions !== null && lookupOptions.all === true
        pinnedLookup(hostname, lookupOptions, (error, address, family) => {
          if (error) return done(error)
          pinnedLookups.push(address)
          if (all) done(null, [{ address: '127.0.0.1', family: 4 }])
          else done(null, '127.0.0.1', 4)
        })
      }
    }
    return originalConnect.apply(this, args)
  }
  t.after(() => {
    dns.promises.lookup = promised
    net.connect = originalConnect
    upstream.closeAllConnections()
    upstream.close()
  })

  const port = upstream.address().port
  const first = await fetchGuestResource(`http://${host}:${port}/one.png`, { maxBytes: 1024 })
  await delay(20)
  const second = await fetchGuestResource(`http://${host}:${port}/two.png`, { maxBytes: 1024 })
  assert.equal(first.toString(), 'one')
  assert.equal(second.toString(), 'two')
  assert.equal(vettingLookups, 1)
  assert.equal(remotePorts.length, 1, 'both upstream responses arrive on one pooled socket')
  assert.ok(pinnedLookups.flat().some(entry => entry === '192.0.2.10' || entry?.address === '192.0.2.10'))
})

test('overridden globalThis.fetch receives clean init while repeated same-origin fetches reuse vetted DNS', async t => {
  const promised = dns.promises.lookup
  const originalFetch = globalThis.fetch
  const host = `cache-${randomUUID()}.test`
  const seen = []
  let lookups = 0
  dns.promises.lookup = async () => { lookups++; return [{ address: '93.184.216.34', family: 4 }] }
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), hasDispatcher: 'dispatcher' in (init ?? {}) })
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
  }
  t.after(() => { dns.promises.lookup = promised; globalThis.fetch = originalFetch })

  for (const path of ['one.png', 'two.png']) {
    const bytes = await fetchGuestResource(`https://${host}/${path}`, { maxBytes: 1024 })
    assert.deepEqual([...bytes], [1, 2, 3])
  }
  assert.equal(lookups, 1, 'same-origin requests inside the short verified lifetime do not repeat DNS setup')
  assert.deepEqual(seen, [
    { url: `https://${host}/one.png`, hasDispatcher: false },
    { url: `https://${host}/two.png`, hasDispatcher: false },
  ])
})
