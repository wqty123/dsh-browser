import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectJson, runWebFetch, webFetchTools } from '../lib/tool-browser/tools-web-fetch.js'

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
    assert.match(out.text, /\[link\]\(\/x\)/)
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
    await assert.rejects(runWebFetch({ ...spec(`${fixture.url}/big`), maxBytes: 5 }), /web_fetch:too_large/)
    await assert.rejects(runWebFetch({ ...spec(`${fixture.url}/html`), format: 'json' }), /web_fetch:non_json/)
  } finally { await fixture.close() }
})

test('web_fetch refuses private hosts unless explicitly allowed', async () => {
  await assert.rejects(runWebFetch({ ...spec('http://127.0.0.1:1/'), allowPrivateNetwork: false }), /web_fetch:private_network/)
})

test('web_fetch JSON projection is deterministic and missing values are null', () => {
  assert.deepEqual(projectJson({ data: { items: [{ name: 'one' }] }, total: 1 }, {
    first: 'data.items[0].name',
    total: 'total',
    missing: 'data.items[2].name',
  }), { first: 'one', total: 1, missing: null })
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
  } finally { await fixture.close() }
})
