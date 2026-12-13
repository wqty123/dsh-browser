import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectJson, runWebFetch, webFetchTools } from '../lib/tool-browser/tools-web-fetch.js'
import { extractPdfText } from '../lib/tool-browser/pdf-extract.js'
import { pdfFixture, webFetchToolset } from './web-fetch-pdf-fixture.mjs'
import { noProxyMatches, resolveWebFetchProxy, webFetchProxyDiagnostics, clearWebFetchProxyCacheForTests } from '../lib/host/web-fetch-proxy.js'
import { DEFAULT_SETTINGS } from '../lib/browser/settings.js'

async function serve(handler) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

const spec = url => ({
  url,
  format: 'auto',
  timeoutMs: 3000,
  maxBytes: 100000,
  maxChars: 2000,
  followRedirects: true,
  output: 'inline',
  allowPrivateNetwork: true,
})


function preserveProxyEnv(t, values) {
  const keys = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'DSH_BROWSER_DISABLE_SYSTEM_PROXY']
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  for (const key of keys) delete process.env[key]
  Object.assign(process.env, values)
  clearWebFetchProxyCacheForTests()
  t.after(() => {
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key]
      else process.env[key] = old[key]
    }
    clearWebFetchProxyCacheForTests()
  })
}

test('settings default allows private web_fetch while keeping proxy configurable', () => {
  assert.equal(DEFAULT_SETTINGS.network.webFetchAllowPrivateNetwork, true)
  assert.equal(DEFAULT_SETTINGS.network.webFetchProxyUrl, '')
})

test('NO_PROXY matching covers exact hosts, suffixes, wildcard, localhost and CIDR entries', () => {
  assert.equal(noProxyMatches('example.com', 443, 'example.com'), true)
  assert.equal(noProxyMatches('www.example.com', 443, '.example.com'), true)
  assert.equal(noProxyMatches('example.com', 443, '.example.com'), true)
  assert.equal(noProxyMatches('badexample.com', 443, 'example.com'), false)
  assert.equal(noProxyMatches('anything.test', undefined, '*'), true)
  assert.equal(noProxyMatches('localhost', 80, 'localhost'), true)
  assert.equal(noProxyMatches('127.0.0.1', 8080, '127.0.0.0/8'), true)
  assert.equal(noProxyMatches('127.0.0.1', 8080, '127.0.0.0/8:8080'), true)
  assert.equal(noProxyMatches('127.0.0.1', 8081, '127.0.0.0/8:8080'), false)
  assert.equal(noProxyMatches('[::1]', 80, '::1'), true)
  assert.equal(noProxyMatches('intranet', 80, '<local>'), true)
  assert.equal(noProxyMatches('intranet.example.com', 80, '<local>'), false)
})

test('HTTPS_PROXY is selected for HTTPS targets', async t => {
  const proxy = await serve((req, res) => res.end())
  preserveProxyEnv(t, { HTTPS_PROXY: proxy.url, DSH_BROWSER_DISABLE_SYSTEM_PROXY: '1' })
  try {
    const resolved = await resolveWebFetchProxy(new URL('https://93.184.216.34/'), undefined)
    assert.equal(resolved.source, 'environment')
    assert.equal(resolved.url.href, `${proxy.url}/`)
  } finally { await proxy.close() }
})

test('inherited IPv6 literal proxy addresses resolve without bracketed DNS input', async t => {
  preserveProxyEnv(t, { HTTP_PROXY: 'http://[::1]:8080', DSH_BROWSER_DISABLE_SYSTEM_PROXY: '1' })
  const resolved = await resolveWebFetchProxy(new URL('http://93.184.216.34/'), undefined)
  assert.equal(resolved.source, 'environment')
  assert.deepEqual(resolved.addresses[0], { address: '::1', family: 6 })
})

test('web_fetch inherits HTTP_PROXY for a matching target and reports the inherited lane', async t => {
  let proxyHits = 0
  const proxy = await serve((req, res) => {
    proxyHits += 1
    assert.match(String(req.url), /^http:\/\/93\.184\.216\.34\//)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('through-env-proxy')
  })
  preserveProxyEnv(t, { HTTP_PROXY: proxy.url, DSH_BROWSER_DISABLE_SYSTEM_PROXY: '1' })
  try {
    const out = await runWebFetch({ ...spec('http://93.184.216.34/'), allowPrivateNetwork: false })
    assert.equal(out.status, 200)
    assert.equal(out.text, 'through-env-proxy')
    assert.equal(out.proxyMode, 'environment-pinned')
    assert.equal(proxyHits, 1)
  } finally { await proxy.close() }
})

test('web_fetch lets a trusted inherited proxy resolve a proxy-only hostname', async t => {
  let proxyHits = 0
  const proxy = await serve((req, res) => {
    proxyHits += 1
    assert.equal(req.url, 'http://intranet-only.invalid/')
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('resolved-by-proxy')
  })
  preserveProxyEnv(t, { HTTP_PROXY: proxy.url, DSH_BROWSER_DISABLE_SYSTEM_PROXY: '1' })
  try {
    const out = await runWebFetch({ ...spec('http://intranet-only.invalid/'), allowPrivateNetwork: false })
    assert.equal(out.text, 'resolved-by-proxy')
    assert.equal(out.proxyMode, 'environment-pinned')
    assert.equal(proxyHits, 1)
  } finally { await proxy.close() }
})

test('web_fetch honors NO_PROXY instead of the inherited environment proxy', async t => {
  let proxyHits = 0
  const proxy = await serve((req, res) => {
    proxyHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('proxy')
  })
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('direct-private')
  })
  preserveProxyEnv(t, { HTTP_PROXY: proxy.url, NO_PROXY: '127.0.0.0/8', DSH_BROWSER_DISABLE_SYSTEM_PROXY: '1' })
  try {
    const out = await runWebFetch(spec(fixture.url))
    assert.equal(out.text, 'direct-private')
    assert.equal(out.proxyMode, undefined)
    assert.equal(proxyHits, 0)
  } finally { await proxy.close(); await fixture.close() }
})

test('explicit webFetchProxyUrl overrides an inherited environment proxy', async t => {
  let explicitHits = 0
  let inheritedHits = 0
  const explicitProxy = await serve((req, res) => {
    explicitHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('through-explicit-proxy')
  })
  const inheritedProxy = await serve((req, res) => {
    inheritedHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('through-inherited-proxy')
  })
  preserveProxyEnv(t, { HTTP_PROXY: inheritedProxy.url, DSH_BROWSER_DISABLE_SYSTEM_PROXY: '1' })
  try {
    const out = await runWebFetch({ ...spec('http://93.184.216.34/'), proxyUrl: explicitProxy.url, allowPrivateNetwork: false })
    assert.equal(out.text, 'through-explicit-proxy')
    assert.equal(out.proxyMode, 'operator-static-pinned')
    assert.equal(explicitHits, 1)
    assert.equal(inheritedHits, 0)
  } finally { await explicitProxy.close(); await inheritedProxy.close() }
})

test('web_fetch does not silently use direct egress for an invalid explicit proxy', async t => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('direct')
  })
  preserveProxyEnv(t, { DSH_BROWSER_DISABLE_SYSTEM_PROXY: '1' })
  try {
    await assert.rejects(runWebFetch({ ...spec(fixture.url), proxyUrl: 'not a proxy url' }), error => {
      assert.equal(error.errorClass, 'invalid_proxy')
      return true
    })
    await assert.rejects(runWebFetch({ ...spec('http://93.184.216.34/'), proxyUrl: 'http://127.0.0.1:1', timeoutMs: 500 }), error => {
      assert.equal(error.errorClass, 'network_failed')
      return true
    })
  } finally { await fixture.close() }
})

test('web_fetch blocks a local-interface alias for the DSH control listener', async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('control-plane')
  })
  await new Promise(resolve => server.listen(0, '0.0.0.0', resolve))
  const port = server.address().port
  const lan = Object.values(networkInterfaces()).flat().find(entry => entry && entry.family === 'IPv4' && !entry.internal)?.address
  const old = process.env.DSH_WEB_URL
  process.env.DSH_WEB_URL = `http://127.0.0.1:${port}`
  t.after(() => {
    if (old === undefined) delete process.env.DSH_WEB_URL
    else process.env.DSH_WEB_URL = old
  })
  try {
    if (lan !== undefined) {
      await assert.rejects(runWebFetch(spec(`http://${lan}:${port}/`)), error => {
        assert.equal(error.errorClass, 'dsh_control_origin_blocked')
        return true
      })
    }
  } finally { await new Promise(resolve => server.close(resolve)) }
})

test('malformed inherited proxy falls back with a doctor diagnostic rather than failing the request', async t => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('direct-after-diagnostic')
  })
  preserveProxyEnv(t, { HTTP_PROXY: 'not a proxy url', DSH_BROWSER_DISABLE_SYSTEM_PROXY: '1' })
  try {
    const out = await runWebFetch(spec(fixture.url))
    assert.equal(out.text, 'direct-after-diagnostic')
    assert.ok(webFetchProxyDiagnostics().some(line => line.includes('inherited proxy ignored')))
  } finally { await fixture.close() }
})

test('web_fetch blocks a public-to-private redirect even when private fetch is allowed', async t => {
  const privateTarget = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('must-not-be-fetchable')
  })
  const proxy = await serve((req, res) => {
    res.writeHead(302, { location: `${privateTarget.url}/metadata` })
    res.end()
  })
  preserveProxyEnv(t, { HTTP_PROXY: proxy.url, DSH_BROWSER_DISABLE_SYSTEM_PROXY: '1' })
  try {
    await assert.rejects(runWebFetch({ ...spec('http://93.184.216.34/start'), allowPrivateNetwork: true }), error => {
      assert.equal(error.errorClass, 'private_redirect_blocked')
      assert.equal(error.code, 'BROWSER_WEB_FETCH_PRIVATE_REDIRECT_BLOCKED')
      return true
    })
  } finally { await proxy.close(); await privateTarget.close() }
})

test('web_fetch blocks the DSH host control origin even when private access is allowed', async t => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('control-plane')
  })
  const old = process.env.DSH_WEB_URL
  process.env.DSH_WEB_URL = fixture.url
  t.after(() => {
    if (old === undefined) delete process.env.DSH_WEB_URL
    else process.env.DSH_WEB_URL = old
  })
  try {
    await assert.rejects(runWebFetch(spec(fixture.url)), error => {
      assert.equal(error.errorClass, 'dsh_control_origin_blocked')
      return true
    })
  } finally { await fixture.close() }
})

test('web_fetch blocks a private redirect after a private-to-public redirect chain', async t => {
  const privateTarget = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('must-not-be-fetchable')
  })
  const start = await serve((req, res) => {
    res.writeHead(302, { location: 'http://93.184.216.34/public' })
    res.end()
  })
  const proxy = await serve((req, res) => {
    res.writeHead(302, { location: `${privateTarget.url}/metadata` })
    res.end()
  })
  preserveProxyEnv(t, { HTTP_PROXY: proxy.url, NO_PROXY: '127.0.0.0/8', DSH_BROWSER_DISABLE_SYSTEM_PROXY: '1' })
  try {
    await assert.rejects(runWebFetch({ ...spec(`${start.url}/start`), allowPrivateNetwork: true }), error => {
      assert.equal(error.errorClass, 'private_redirect_blocked')
      return true
    })
  } finally { await proxy.close(); await start.close(); await privateTarget.close() }
})

test('cloud metadata addresses stay blocked when private network access is allowed', async () => {
  await assert.rejects(runWebFetch({ ...spec('http://169.254.169.254/latest/meta-data'), allowPrivateNetwork: true }), error => {
    assert.equal(error.errorClass, 'metadata_blocked')
    return true
  })
  await assert.rejects(runWebFetch({ ...spec('http://[fd00:ec2::254]/latest/meta-data'), allowPrivateNetwork: true }), error => {
    assert.equal(error.errorClass, 'metadata_blocked')
    return true
  })
})

test('web_fetch auto-detects JSON and keeps non-2xx status as evidence', async () => {
  const fixture = await serve((req, res) => {
    res.writeHead(422, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'validation failed', field: 'email' }))
  })
  try {
    const out = await runWebFetch(spec(`${fixture.url}/api?token=secret`))
    assert.equal(out.status, 422)
    assert.equal(out.format, 'json')
    assert.equal(out.json.field, 'email')
    assert.match(out.text, /validation failed/)
    assert.match(out.finalUrl, /token=%5Bredacted%5D|token=\[redacted\]/)
  } finally { await fixture.close() }
})

test('web_fetch converts HTML to compact markdown', async () => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><head><script>bad()</script></head><body><h1>Title</h1><p>Hello <a href="/x">link</a></p><ul><li>one</li></ul></body></html>')
  })
  try {
    const out = await runWebFetch(spec(fixture.url))
    assert.equal(out.format, 'markdown')
    assert.match(out.text, /^# Title/)
    assert.match(out.text, /\[link\]\(http:\/\/127\.0\.0\.1:\d+\/x\)/)
    assert.doesNotMatch(out.text, /bad\(\)/)
  } finally { await fixture.close() }
})

test('web_fetch follows bounded redirects', async () => {
  const fixture = await serve((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { location: '/end' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('done')
  })
  try {
    const out = await runWebFetch(spec(`${fixture.url}/start`))
    assert.equal(out.status, 200)
    assert.equal(out.redirected, true)
    assert.equal(out.redirectChain.length, 1)
    assert.match(out.text, /done/)
  } finally { await fixture.close() }
})

test('web_fetch enforces byte and JSON contracts', async () => {
  const fixture = await serve((req, res) => {
    if (req.url === '/html') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<h1>not json</h1>')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '20' })
    res.end('x'.repeat(20))
  })
  try {
    await assert.rejects(runWebFetch({ ...spec(`${fixture.url}/big`), maxBytes: 5 }), error => {
      assert.equal(error.errorClass, 'too_large')
      assert.equal(error.code, 'BROWSER_WEB_FETCH_TOO_LARGE')
      assert.match(error.message, /web_fetch:too_large/)
      return true
    })
    await assert.rejects(runWebFetch({ ...spec(`${fixture.url}/html`), format: 'json' }), /web_fetch:non_json/)
  } finally { await fixture.close() }
})

test('web_fetch refuses private hosts unless explicitly allowed', async () => {
  await assert.rejects(runWebFetch({ ...spec('http://127.0.0.1:1/'), allowPrivateNetwork: false }), /web_fetch:private_network/)
})


test('settings network controls enable private web_fetch through the execution snapshot', async () => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('private-ok')
  })
  const scopeFor = enabled => ({
    ctx: { get: () => undefined },
    config: {},
    state: { configRestrictedTo: undefined, restrictedByTask: new Map() },
    execution: { live: () => ({ preferences: { network: { webFetchAllowPrivateNetwork: enabled, webFetchProxyUrl: '' } } }) },
    timeoutMs: 5000,
  })
  const exec = { agent: { id: `webfetch-settings-${Date.now()}` } }
  try {
    const denied = webFetchTools(scopeFor(false))[0]
    await assert.rejects(denied.execute({ url: fixture.url }, exec), /web_fetch:private_network/)
    const allowed = webFetchTools(scopeFor(true))[0]
    const value = await allowed.execute({ url: fixture.url, output: 'inline' }, exec)
    assert.equal(value.status, 200)
    assert.match(value.text, /private-ok/)
  } finally { await fixture.close() }
})


test('web_fetch refuses hexadecimal IPv4-mapped IPv6 private addresses', async () => {
  await assert.rejects(runWebFetch({ ...spec('http://[::ffff:7f00:1]/'), allowPrivateNetwork: false }), /web_fetch:private_network/)
  await assert.rejects(runWebFetch({ ...spec('http://[::ffff:a0a:1]/'), allowPrivateNetwork: false }), /web_fetch:private_network/)
})

test('web_fetch applies IPv4 policy inside the NAT64 well-known prefix', async () => {
  await assert.rejects(runWebFetch({ ...spec('http://[64:ff9b::7f00:1]/'), allowPrivateNetwork: false }), /web_fetch:private_network/)
  await assert.rejects(runWebFetch({ ...spec('http://[64:ff9b::c000:201]:9/'), allowPrivateNetwork: false, timeoutMs: 200 }), error => {
    assert.notEqual(error.errorClass, 'private_network')
    return true
  })
  await assert.rejects(runWebFetch({ ...spec('http://[64:ff9b:1::c000:201]/'), allowPrivateNetwork: false }), /web_fetch:private_network/)
})

test('web_fetch strips credential-like headers after a cross-origin redirect', async () => {
  let seen
  const target = await serve((req, res) => {
    seen = req.headers
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('target')
  })
  const source = await serve((req, res) => {
    res.writeHead(302, { location: target.url + '/final' })
    res.end()
  })
  try {
    const out = await runWebFetch({ ...spec(source.url + '/start'), headers: { authorization: 'Bearer secret', cookie: 'session=secret', 'x-api-key': 'secret', 'x-keep': 'yes' } })
    assert.equal(out.status, 200)
    assert.equal(seen.authorization, undefined)
    assert.equal(seen.cookie, undefined)
    assert.equal(seen['x-api-key'], undefined)
    assert.equal(seen['x-keep'], 'yes')
  } finally { await source.close(); await target.close() }
})

test('web_fetch auto trusts an HTML content type before sniffing leading whitespace', async () => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('\n<html><body><h1>Leading</h1></body></html>')
  })
  try {
    const out = await runWebFetch(spec(fixture.url))
    assert.equal(out.format, 'markdown')
    assert.match(out.text, /Leading/)
  } finally { await fixture.close() }
})

test('web_fetch refresh of a deleted resource invalidates the cached success', async () => {
  let deleted = false
  const fixture = await serve((req, res) => {
    if (deleted) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('gone'); return }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('present')
  })
  const url = `${fixture.url}/cache-${Date.now()}`
  try {
    const first = await runWebFetch({ ...spec(url), cache: 'reuse' })
    assert.equal(first.status, 200)
    deleted = true
    const refreshed = await runWebFetch({ ...spec(url), cache: 'refresh' })
    assert.equal(refreshed.status, 404)
    const reused = await runWebFetch({ ...spec(url), cache: 'reuse' })
    assert.equal(reused.status, 404)
    assert.equal(reused.cached, undefined)
  } finally { await fixture.close() }
})


test('web_fetch auto-detects JSON payloads served as text/plain', async () => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('{"items":[1,2,3]}')
  })
  try {
    const out = await runWebFetch(spec(fixture.url))
    assert.equal(out.format, 'json')
    assert.deepEqual(out.json, { items: [1, 2, 3] })
  } finally { await fixture.close() }
})

test('web_fetch JSON projection is deterministic and missing values are null', () => {
  assert.deepEqual(projectJson({ data: { items: [{ name: 'one' }] }, total: 1 }, {
    first: 'data.items[0].name',
    total: 'total',
    missing: 'data.items[2].name',
  }), { first: 'one', total: 1, missing: null })
})

test('web_fetch JSON projection reads own constructor and prototype data fields', () => {
  const value = JSON.parse('{"item":{"constructor":"Acme","prototype":{"kind":"tool"},"__proto__":{"own":true}}}')
  assert.deepEqual(projectJson(value, {
    builder: 'item.constructor',
    kind: 'item.prototype.kind',
    own: 'item.__proto__.own',
  }), { builder: 'Acme', kind: 'tool', own: true })
})

test('web_fetch_batch fetches independent URLs in parallel and keeps per-URL errors', async () => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ field: 'ok', url: req.url }))
  })
  const tools = new Map(webFetchTools({
    ctx: { get: () => undefined },
    state: { restrictedByTask: new Map(), configRestrictedTo: undefined },
    config: { webFetchAllowPrivateNetwork: true },
    timeoutMs: 5000,
  }).map(tool => [tool.name, tool]))
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-web-fetch-batch-'))
    const value = await tools.get('dsh_browser_web_fetch_batch').execute({
      urls: [`${fixture.url}/api`, 'http://127.0.0.1:1/unreachable'],
      schema: { field: 'field' },
    }, { agent: { id: 'batch-test', session: { header: { cwd } } } })
    assert.equal(value.count, 2)
    assert.equal(value.okCount, 1)
    assert.equal(value.results[0].ok, true)
    assert.equal(value.results[0].extracted.field, 'ok')
    assert.equal(value.results[1].ok, false)
    assert.match(value.results[1].error, /web_fetch:/)
    assert.equal(value.results[1].errorClass, 'network_failed')
    assert.equal(value.results[1].errorCode, 'BROWSER_WEB_FETCH_NETWORK_FAILED')
  } finally { await fixture.close() }
})


test('web_fetch validates URLs, redirect targets, streaming size, charset and sensitive headers', async () => {
  await assert.rejects(runWebFetch(spec('not-a-url')), /web_fetch:invalid_url/)
  await assert.rejects(runWebFetch(spec('ftp://example.test/file')), /web_fetch:blocked_scheme/)
  const fixture = await serve((req, res) => {
    if (req.url === '/no-location') {
      res.writeHead(302)
      res.end()
      return
    }
    if (req.url === '/bad-location') {
      res.writeHead(302, { location: 'http://[bad' })
      res.end()
      return
    }
    if (req.url === '/chunked') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=not-a-real-charset', 'set-cookie': 'session=secret' })
      res.write('x'.repeat(8))
      res.end('x'.repeat(8))
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  try {
    await assert.rejects(runWebFetch(spec(`${fixture.url}/no-location`)), /redirect without a Location/)
    await assert.rejects(runWebFetch(spec(`${fixture.url}/bad-location`)), /invalid redirect Location/)
    await assert.rejects(runWebFetch({ ...spec(`${fixture.url}/chunked`), maxBytes: 9 }), /body exceeds maxBytes/)
    const out = await runWebFetch(spec(`${fixture.url}/chunked`))
    assert.equal(out.text, 'x'.repeat(16), 'unknown charset falls back to utf-8 decoding')
    assert.equal(out.headers['set-cookie'], '[redacted]')
  } finally { await fixture.close() }
})

test('web_fetch binary auto output writes a raw artifact and render paths stay bounded', async () => {
  const bytes = Buffer.from([0, 1, 2, 3, 255])
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(bytes)
  })
  const tools = new Map(webFetchTools({
    ctx: { get: () => undefined },
    state: { restrictedByTask: new Map(), configRestrictedTo: undefined },
    config: { webFetchAllowPrivateNetwork: true },
    timeoutMs: 5000,
  }).map(tool => [tool.name, tool]))
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-web-fetch-artifact-'))
    const exec = { agent: { id: 'artifact-test', session: { header: { cwd } } } }
    const value = await tools.get('dsh_browser_web_fetch').execute({ url: fixture.url }, exec)
    assert.equal(value.format, 'bytes')
    assert.equal(value.artifactPath.includes('.dsh-browser'), true)
    assert.deepEqual([...readFileSync(value.artifactPath)], [...bytes])
    assert.match(tools.get('dsh_browser_web_fetch').output.render({}, value)[0].text, /artifact:/)
    const inline = { ...value, artifactPath: undefined, extracted: { ok: 1 } }
    assert.match(tools.get('dsh_browser_web_fetch').output.render({}, inline)[0].text, /"ok":1/)
    const bare = { ...value, artifactPath: undefined, extracted: undefined, text: undefined }
    assert.doesNotMatch(tools.get('dsh_browser_web_fetch').output.render({}, bare)[0].text, /artifact:/)
  } finally { await fixture.close() }
})

test('web_fetch tool validates headers and schema extraction input', async () => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<h1>html</h1>')
  })
  const tools = new Map(webFetchTools({
    ctx: { get: () => undefined },
    state: { restrictedByTask: new Map(), configRestrictedTo: undefined },
    config: { webFetchAllowPrivateNetwork: true },
    timeoutMs: 5000,
  }).map(tool => [tool.name, tool]))
  try {
    const exec = { agent: { id: 'validate-test', session: { header: { cwd: process.cwd() } } } }
    await assert.rejects(tools.get('dsh_browser_web_fetch').execute({ url: fixture.url, headers: { 'x-test': 1 } }, exec), /invalid_headers/)
    await assert.rejects(tools.get('dsh_browser_web_fetch').execute({ url: fixture.url, schema: { title: 'title' } }, exec), /schema extraction requires a JSON response/)
    await assert.rejects(tools.get('dsh_browser_web_fetch_batch').execute({ urls: [] }, exec), /1-25/)
    await assert.rejects(tools.get('dsh_browser_web_fetch_batch').execute({ urls: Array.from({ length: 26 }, (_, i) => `https://example.test/${i}`) }, exec), /at most 25/)
  } finally { await fixture.close() }
})


test('web_fetch rejects reserved address ranges and DNS failure branches', async () => {
  for (const url of ['http://localhost/', 'http://172.16.0.1/', 'http://100.64.0.1/', 'http://224.0.0.1/', 'http://[::1]/']) {
    await assert.rejects(runWebFetch({ ...spec(url), allowPrivateNetwork: false }), /web_fetch:private_network/)
  }
  await assert.rejects(runWebFetch({ ...spec('https://nonexistent.invalid/'), allowPrivateNetwork: false, timeoutMs: 500 }), /web_fetch:network_failed/)
})

test('web_fetch inline JSON extraction accepts valid custom headers', async () => {
  let authorization
  const fixture = await serve((req, res) => {
    authorization = req.headers['x-evidence']
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: { value: 42 } }))
  })
  const tools = new Map(webFetchTools({
    ctx: { get: () => undefined },
    state: { restrictedByTask: new Map(), configRestrictedTo: undefined },
    config: { webFetchAllowPrivateNetwork: true },
    timeoutMs: 5000,
  }).map(tool => [tool.name, tool]))
  try {
    const value = await tools.get('dsh_browser_web_fetch').execute({
      url: fixture.url,
      headers: { 'x-evidence': 'yes' },
      schema: { answer: 'data.value' },
      output: 'inline',
    }, { agent: { id: 'inline-json-test', session: { header: { cwd: process.cwd() } } } })
    assert.equal(authorization, 'yes')
    assert.equal(value.extracted.answer, 42)
    assert.equal(typeof value.text, 'string')
  } finally { await fixture.close() }
})

test('web_fetch_batch renderer covers artifact, text, extraction, truncation and error rows', () => {
  const tools = new Map(webFetchTools({
    ctx: { get: () => undefined },
    state: { restrictedByTask: new Map(), configRestrictedTo: undefined },
    config: {},
    timeoutMs: 5000,
  }).map(tool => [tool.name, tool]))
  const render = tools.get('dsh_browser_web_fetch_batch').output.render
  const ok = { ok: true, status: 200, finalUrl: 'https://example.test/a', bytes: 3, artifactPath: '/tmp/a', text: 'abc', truncated: true, extracted: { a: 1 } }
  const minimal = { ok: true, status: 204, finalUrl: 'https://example.test/b', bytes: 0 }
  const failed = { ok: false, url: 'https://example.test/c', error: 'web_fetch:network_failed' }
  const text = render({}, { count: 3, okCount: 2, results: [ok, minimal, failed] })[0].text
  assert.match(text, /2\/3 fetched/)
  assert.match(text, /artifact: \/tmp\/a/)
  assert.match(text, /truncated; use output=artifact/)
  assert.match(text, /\{"a":1\}/)
  assert.match(text, /ok 204 https:\/\/example\.test\/b \(0 bytes\)/)
  assert.match(text, /error https:\/\/example\.test\/c: web_fetch:network_failed/)
})

test('web_fetch evaluates a public DNS answer before the network attempt', async () => {
  await assert.rejects(runWebFetch({ ...spec('http://dns.google:1/'), allowPrivateNetwork: false, timeoutMs: 300 }), /web_fetch:/)
})

test('web_fetch sends explicit byte ranges and reports range evidence', async () => {
  const fixture = await serve((req, res) => {
    assert.equal(req.headers.range, 'bytes=2-5')
    res.writeHead(206, { 'content-type': 'text/plain', 'content-range': 'bytes 2-5/10' })
    res.end('cdef')
  })
  try {
    const out = await runWebFetch({ ...spec(fixture.url), range: '2-5' })
    assert.equal(out.status, 206)
    assert.equal(out.text, 'cdef')
    assert.equal(out.range, 'bytes=2-5')
    assert.equal(out.rangeIgnored, false)
    assert.equal(out.contentRange, 'bytes 2-5/10')
    assert.equal(out.headers['content-range'], 'bytes 2-5/10')
    await assert.rejects(runWebFetch({ ...spec(fixture.url), range: '9-2' }), error => {
      assert.equal(error.errorClass, 'invalid_range')
      return true
    })
  } finally { await fixture.close() }
})

test('web_fetch explicit per-task cache reuses and refreshes bounded GET evidence', async () => {
  let hits = 0
  const fixture = await serve((req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ hit: hits }))
  })
  try {
    const base = { ...spec(fixture.url), cacheKey: 'cache-test', cacheTtlMs: 5000 }
    const first = await runWebFetch({ ...base, cache: 'reuse' })
    const second = await runWebFetch({ ...base, cache: 'reuse' })
    const third = await runWebFetch({ ...base, cache: 'refresh' })
    assert.equal(first.json.hit, 1)
    assert.equal(second.json.hit, 1)
    assert.equal(second.cached, true)
    assert.equal(typeof second.cacheAgeMs, 'number')
    assert.equal(third.json.hit, 2)
    assert.equal(third.cached, undefined)
    assert.equal(hits, 2)
    const uncached = await runWebFetch({ ...base, cache: 'off' })
    assert.equal(uncached.json.hit, 3)
  } finally { await fixture.close() }
})

test('web_fetch reports ignored ranges and keeps cache keys representation-specific', async () => {
  let hits = 0
  const fixture = await serve((req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('abcdef')
  })
  try {
    const ranged = await runWebFetch({ ...spec(fixture.url), range: '0-1' })
    assert.equal(ranged.status, 200)
    assert.equal(ranged.rangeIgnored, true)
    const base = { ...spec(fixture.url), range: '0-5', cache: 'reuse', cacheKey: 'representation-key-test', cacheTtlMs: 5000 }
    const narrow = await runWebFetch({ ...base, maxChars: 4 })
    const wide = await runWebFetch({ ...base, maxChars: 200 })
    const repeated = await runWebFetch({ ...base, maxChars: 200 })
    assert.equal(narrow.truncated, true)
    assert.equal(wide.truncated, false)
    assert.equal(repeated.cached, true)
    assert.equal(hits, 3, 'range, narrow representation, and wide representation are independent cache entries')
  } finally { await fixture.close() }
})

test('operator-configured static proxy carries HTTP requests and is pinned evidence', async () => {
  const seen = []
  const proxy = await serve((req, res) => {
    seen.push(req.url)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('through proxy')
  })
  try {
    const out = await runWebFetch({ ...spec('http://127.0.0.1:18080/path'), proxyUrl: proxy.url })
    assert.equal(out.status, 200)
    assert.equal(out.text, 'through proxy')
    assert.equal(out.proxyMode, 'operator-static-pinned')
    assert.deepEqual(seen, ['http://127.0.0.1:18080/path'])
  } finally { await proxy.close() }
})

test('operator-configured static proxy rejects unsafe proxy URLs', async () => {
  await assert.rejects(runWebFetch({ ...spec('http://127.0.0.1:9/'), proxyUrl: 'socks5://proxy.example:1080' }), /web_fetch:invalid_proxy/)
  await assert.rejects(runWebFetch({ ...spec('http://127.0.0.1:9/'), proxyUrl: 'http://user:pass@proxy.example:8080' }), /must not embed credentials/)
  await assert.rejects(runWebFetch({ ...spec('http://127.0.0.1:9/'), proxyUrl: 'http://proxy.example:8080/path' }), /must be an origin/)
})

test('web_fetch supports clean_html and selector extraction hints', async () => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><head><title>Docs</title></head><body><nav>chrome</nav><main><section id="content"><table><tr><th>A</th></tr><tr><td>1</td></tr></table></section></main></body></html>')
  })
  try {
    const out = await runWebFetch({ ...spec(fixture.url), format: 'clean_html', selector: '#content table' })
    assert.equal(out.format, 'clean_html')
    assert.equal(out.hints.title, 'Docs')
    assert.equal(out.hints.selectorMatched, true)
    assert.match(out.text, /^<table>/)
    assert.match(out.text, /<th>A<\/th>/)
    assert.doesNotMatch(out.text, /chrome|class=|<nav/)
  } finally { await fixture.close() }
})

test('web_fetch reports unmatched selectors and SPA shell hints in rendered output', async () => {
  const shell = `<html><head><script type="module">${'x'.repeat(9000)}</script></head><body><div id="root"></div></body></html>`
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(shell)
  })
  const tools = new Map(webFetchTools({
    ctx: { get: () => undefined },
    state: { restrictedByTask: new Map(), configRestrictedTo: undefined },
    config: { webFetchAllowPrivateNetwork: true },
    timeoutMs: 5000,
  }).map(tool => [tool.name, tool]))
  try {
    const exec = { agent: { id: 'selector-hint-test', session: { header: { cwd: process.cwd() } } } }
    const value = await tools.get('dsh_browser_web_fetch').execute({ url: fixture.url, selector: '.missing', output: 'inline' }, exec)
    assert.equal(value.hints.selectorMatched, false)
    assert.equal(value.hints.spaShell, true)
    const rendered = tools.get('dsh_browser_web_fetch').output.render({}, value)[0].text
    assert.match(rendered, /JS-rendered SPA shell detected; retry with dsh_browser_open/)
    assert.match(rendered, /selector matched no HTML elements/)
  } finally { await fixture.close() }
})

test('web_fetch cache keys isolate selector and format representations', async () => {
  let hits = 0
  const fixture = await serve((req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<main><p>Alpha</p><section><p>Beta</p></section></main>')
  })
  try {
    const base = { ...spec(fixture.url), cache: 'reuse', cacheKey: 'selector-cache-test', cacheTtlMs: 5000, maxChars: 2000 }
    await runWebFetch({ ...base, selector: 'main' })
    await runWebFetch({ ...base, selector: 'main' })
    await runWebFetch({ ...base, selector: 'section' })
    await runWebFetch({ ...base, selector: 'section', format: 'clean_html' })
    assert.equal(hits, 3, 'selector and format variations must not share cached representations')
  } finally { await fixture.close() }
})

const encryptedPdfBase64 = 'JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPDVjOThiOWFkMzY+Cj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9UeXBlIC9QYWdlcwovQ291bnQgMQovS2lkcyBbIDQgMCBSIF0KPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2VzIDIgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9QYWdlCi9NZWRpYUJveCBbIDAgMCA2MTIgNzkyIF0KL1Jlc291cmNlcyA8PAovRm9udCA8PAovRjEgNSAwIFIKPj4KPj4KL0NvbnRlbnRzIDYgMCBSCi9QYXJlbnQgMiAwIFIKPj4KZW5kb2JqCjUgMCBvYmoKPDwKL1R5cGUgL0ZvbnQKL1N1YnR5cGUgL1R5cGUxCi9CYXNlRm9udCAvSGVsdmV0aWNhCj4+CmVuZG9iago2IDAgb2JqCjw8Ci9MZW5ndGggNzIKPj4Kc3RyZWFtCg1bBy0P/lufXk1FTceQTpN7CGuGtpt3pzBJokoa48J4AK9pcI+dNzh77cbtu1nX9EyYqJWbt4hHsbzjSjC47vpUllTU1BOr/wplbmRzdHJlYW0KZW5kb2JqCjcgMCBvYmoKPDwKL1YgMgovUiAzCi9MZW5ndGggMTI4Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPDBkYjU4NTVmYzUzMjY1NjllNzY1OTA2Y2FmNjRlNDQyOWE0YzIwZDZlOTk2ZmRlZjk2M2U5YjUwODBmOWUwODM+Ci9VIDxmODA5NGI1MjA1YjdhNWUzY2RkM2U0OTA3ZGVjMjFiYTI4YmY0ZTVlNGU3NThhNDE2NDAwNGU1NmZmZmEwMTA4Pgo+PgplbmRvYmoKeHJlZgowIDgKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAwNTkgMDAwMDAgbiAKMDAwMDAwMDExOCAwMDAwMCBuIAowMDAwMDAwMTY3IDAwMDAwIG4gCjAwMDAwMDAyOTUgMDAwMDAgbiAKMDAwMDAwMDM2NSAwMDAwMCBuIAowMDAwMDAwNDg3IDAwMDAwIG4gCnRyYWlsZXIKPDwKL1NpemUgOAovUm9vdCAzIDAgUgovSW5mbyAxIDAgUgovSUQgWyA8NzQxM2IyY2FjNmJhZDM1NDM2NTU2MzdkOWI3YzZmYmM+IDw3NDEzYjJjYWM2YmFkMzU0MzY1NTYzN2Q5YjdjNmZiYz4gXQovRW5jcnlwdCA3IDAgUgo+PgpzdGFydHhyZWYKNzAyCiUlRU9GCg=='

test('web_fetch extracts readable multi-page PDF text with page metadata', async () => {
  const pdf = pdfFixture([
    ['Readable PDF extraction returns embedded text for agents.', 'The first page keeps line ordering and useful paragraph words.'],
    ['A second page carries more readable prose.', 'Page markers make the resulting evidence easy to inspect.'],
  ])
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/pdf' })
    res.end(pdf)
  })
  try {
    const out = await runWebFetch(spec(`${fixture.url}/paper.pdf`))
    assert.equal(out.format, 'markdown')
    assert.equal(out.hints.pageCount, 2)
    assert.equal(out.hints.extractedPages, 2)
    assert.equal(out.hints.title, 'Readable PDF fixture')
    assert.equal(out.hints.scannedPdf, undefined)
    assert.match(out.text, /\[Page 1\/2\]\nReadable PDF extraction/)
    assert.match(out.text, /Readable PDF extraction returns embedded text/)
    assert.match(out.text, /\[Page 2\/2\]/)
    assert.match(out.text, /second page carries more readable prose/)
  } finally { await fixture.close() }
})

test('pdf extraction caps work at one hundred pages', async () => {
  const pdf = pdfFixture(Array.from({ length: 101 }, (_, index) => [`Page ${index + 1} carries enough readable embedded text for extraction.`]))
  const out = await extractPdfText(new Uint8Array(pdf), { maxChars: 100000 })
  assert.equal(out.pageCount, 101)
  assert.equal(out.extractedPages, 100)
  assert.equal(out.scannedPdf, false)
  assert.match(out.text, /\[Page 100\/101\]/)
  assert.doesNotMatch(out.text, /\[Page 101\/101\]/)
})

test('pdf extraction keeps short embedded text instead of scan fallback', async () => {
  const pdf = pdfFixture([['Yes']])
  const out = await extractPdfText(new Uint8Array(pdf), { maxChars: 1000 })
  assert.equal(out.scannedPdf, false)
  assert.match(out.text, /Yes/)
})

test('pdf extraction keeps numeric content matching its page number', async () => {
  const pdf = pdfFixture([['1']])
  const out = await extractPdfText(new Uint8Array(pdf), { maxChars: 1000 })
  assert.equal(out.scannedPdf, false)
  assert.match(out.text, /1/)
})

test('web_fetch detects PDF magic on octet-stream pdf URLs and truncates extraction', async () => {
  const pdf = pdfFixture([Array.from({ length: 12 }, (_, index) => `Readable line ${index + 1} carries enough embedded PDF text for truncation.`)])
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(pdf)
  })
  try {
    const out = await runWebFetch({ ...spec(`${fixture.url}/download.pdf`), maxChars: 300 })
    assert.equal(out.format, 'markdown')
    assert.equal(out.truncated, true)
    assert.equal(out.text.length, 300)
    assert.match(out.text, /^\[Page 1\/1\]/)
  } finally { await fixture.close() }
})

test('web_fetch_batch extracts PDF text in each successful result', async () => {
  const pdf = pdfFixture([['Batch PDF extraction has enough readable embedded text to avoid scanned fallback.']])
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/pdf' })
    res.end(pdf)
  })
  const tools = webFetchToolset()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-web-fetch-pdf-batch-'))
    const value = await tools.get('dsh_browser_web_fetch_batch').execute({
      urls: [`${fixture.url}/batch.pdf`], output: 'inline',
    }, { agent: { id: 'pdf-batch-test', session: { header: { cwd } } } })
    assert.equal(value.okCount, 1)
    assert.equal(value.results[0].hints.pageCount, 1)
    assert.match(value.results[0].text, /Batch PDF extraction/)
    assert.match(tools.get('dsh_browser_web_fetch_batch').output.render({}, value)[0].text, /Batch PDF extraction/)
  } finally { await fixture.close() }
})

test('web_fetch_batch artifact PDF output does not render raw source', async () => {
  const pdf = pdfFixture([['Artifact-only PDF text should stay out of the batch row.']])
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(pdf)
  })
  const tools = webFetchToolset()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-web-fetch-pdf-batch-artifact-'))
    const value = await tools.get('dsh_browser_web_fetch_batch').execute({
      urls: [`${fixture.url}/batch.pdf`], output: 'artifact',
    }, { agent: { id: 'pdf-batch-artifact-test', session: { header: { cwd } } } })
    assert.equal(value.okCount, 1)
    assert.equal(value.results[0].artifactPath.endsWith('.pdf'), true)
    assert.equal(value.results[0].text, undefined)
    const rendered = tools.get('dsh_browser_web_fetch_batch').output.render({}, value)[0].text
    assert.doesNotMatch(rendered, /%PDF-/)
    assert.doesNotMatch(rendered, /Artifact-only PDF text/)
  } finally { await fixture.close() }
})

test('web_fetch_batch clean_html PDF rows fail explicitly', async () => {
  const pdf = pdfFixture([['PDFs cannot become clean HTML.']])
  const fixture = await serve((req, res) => { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(pdf) })
  const tools = webFetchToolset()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-web-fetch-pdf-clean-html-'))
    const value = await tools.get('dsh_browser_web_fetch_batch').execute({ urls: [`${fixture.url}/batch.pdf`], format: 'clean_html' }, { agent: { id: 'pdf-clean-html-test', session: { header: { cwd } } } })
    assert.equal(value.results[0].ok, false)
    assert.equal(value.results[0].errorCode, 'BROWSER_WEB_FETCH_UNSUPPORTED_FORMAT')
  } finally { await fixture.close() }
})

test('web_fetch cache keys isolate inline and artifact PDF representations', async () => {
  const pdf = pdfFixture([['Cached inline PDF extraction remains readable after artifact reuse.']])
  let hits = 0
  const fixture = await serve((req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'application/pdf' })
    res.end(pdf)
  })
  try {
    const base = { ...spec(`${fixture.url}/cached.pdf`), cache: 'reuse', cacheKey: 'pdf-output-cache-test', cacheTtlMs: 5000 }
    const artifact = await runWebFetch({ ...base, output: 'artifact' })
    const inline = await runWebFetch({ ...base, output: 'inline' })
    const repeated = await runWebFetch({ ...base, output: 'inline' })
    assert.equal(artifact.text, undefined)
    assert.match(inline.text, /Cached inline PDF extraction/)
    assert.equal(inline.cached, undefined)
    assert.equal(repeated.cached, true)
    assert.equal(hits, 2, 'artifact and inline PDF representations use separate cache entries')
  } finally { await fixture.close() }
})

test('web_fetch preserves raw PDF bytes for bytes and artifact output', async () => {
  const pdf = pdfFixture([['Raw artifact preservation must not replace the original PDF bytes.']])
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/pdf' })
    res.end(pdf)
  })
  const tools = webFetchToolset()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-web-fetch-pdf-artifact-'))
    const exec = { agent: { id: 'pdf-artifact-test', session: { header: { cwd } } } }
    for (const args of [{ format: 'bytes' }, { output: 'artifact' }, { output: 'artifact', format: 'clean_html' }]) {
      const value = await tools.get('dsh_browser_web_fetch').execute({ url: `${fixture.url}/raw.pdf`, ...args }, exec)
      assert.equal(value.artifactPath.endsWith('.pdf'), true)
      assert.deepEqual([...readFileSync(value.artifactPath)], [...pdf])
      assert.equal(value.text, undefined)
    }
  } finally { await fixture.close() }
})

test('web_fetch scanned PDFs degrade to a hinted raw artifact', async () => {
  const pdf = pdfFixture([[]])
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/pdf' })
    res.end(pdf)
  })
  const tools = webFetchToolset()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-web-fetch-pdf-scanned-'))
    const value = await tools.get('dsh_browser_web_fetch').execute({ url: `${fixture.url}/scan.pdf` }, { agent: { id: 'pdf-scanned-test', session: { header: { cwd } } } })
    assert.equal(value.hints.scannedPdf, true)
    assert.equal(value.artifactPath.endsWith('.pdf'), true)
    assert.deepEqual([...readFileSync(value.artifactPath)], [...pdf])
    const rendered = tools.get('dsh_browser_web_fetch').output.render({}, value)[0].text
    assert.match(rendered, /PDF appears to be scanned\/image-only \(no embedded text layer\); inspect the saved PDF artifact or open in browser\./)
  } finally { await fixture.close() }
})

test('web_fetch malformed PDFs degrade to a hinted raw artifact', async () => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/pdf' })
    res.end('%PDF-1.4\nbroken')
  })
  const tools = webFetchToolset()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-web-fetch-pdf-malformed-'))
    const value = await tools.get('dsh_browser_web_fetch').execute({ url: `${fixture.url}/broken.pdf` }, { agent: { id: 'pdf-malformed-test', session: { header: { cwd } } } })
    assert.equal(value.hints.parseFailed, true)
    assert.equal(value.artifactPath.endsWith('.pdf'), true)
    assert.match(tools.get('dsh_browser_web_fetch').output.render({}, value)[0].text, /PDF text extraction failed/)
  } finally { await fixture.close() }
})

test('web_fetch encrypted PDFs degrade to a hinted raw artifact', async () => {
  const pdf = Buffer.from(encryptedPdfBase64, 'base64')
  const fixture = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/pdf' })
    res.end(pdf)
  })
  const tools = webFetchToolset()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-web-fetch-pdf-encrypted-'))
    const value = await tools.get('dsh_browser_web_fetch').execute({ url: `${fixture.url}/secret.pdf` }, { agent: { id: 'pdf-encrypted-test', session: { header: { cwd } } } })
    assert.equal(value.hints.encrypted, true)
    assert.equal(value.artifactPath.endsWith('.pdf'), true)
    assert.deepEqual([...readFileSync(value.artifactPath)], [...pdf])
    assert.match(tools.get('dsh_browser_web_fetch').output.render({}, value)[0].text, /PDF is password-protected/)
  } finally { await fixture.close() }
})
