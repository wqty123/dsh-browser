import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/tool-browser/index.js'

function makeContext(browser) {
  const tools = new Map()
  const ctx = {
    tools: { register: tool => { tools.set(tool.name, tool) } },
    systemPrompt: { section: () => undefined },
    effect: () => undefined,
    get: name => name === 'browser' ? browser : undefined,
  }
  return { ctx, tools }
}

function networkBrowser(rows, cdpHistory) {
  const operations = []
  return {
    operations,
    open: async () => 'session-1',
    exists: () => true,
    openUrl: async () => {},
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', truncated: false, elements: [] }),
    pageOperation: async (_session, request) => {
      operations.push(request)
      if (request.operation === 'install') return { ok: true, value: '1' }
      if (request.operation === 'probe' && request.method === 'setNetworkBodyCapture') return { ok: true, value: '1' }
      if (request.operation === 'probe' && request.method === 'read') return { ok: true, value: JSON.stringify(rows) }
      if (request.operation === 'getNetworkHistory') return { ok: true, value: cdpHistory ?? { supported: false, entries: [], reason: 'test carrier has no Network event stream' } }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({ url: 'https://example.test/' }) }
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      return { ok: true, value: '1' }
    },
  }
}

async function openSession(tools, exec) {
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
}

test('network list hides full bodies, marks capture evidence, and filters source kinds', async () => {
  const rows = [
    { sequence: 1, kind: 'fetch', method: 'GET', status: 200, url: 'https://example.test/api', ms: 5, responseBody: '{"secret":"x"}', responseBodySnippet: '{"secret":"x"}' },
    { sequence: 2, kind: 'resource', method: 'GET', status: 200, url: 'https://example.test/app.js', ms: 3 },
    { sequence: 3, kind: 'xhr', method: 'POST', status: 500, url: 'https://example.test/xhr', ms: 7 },
  ]
  const browser = networkBrowser(rows)
  const { ctx, tools } = makeContext(browser)
  apply(ctx, { surface: 'tools' })
  const exec = { agent: { id: 'network-evidence', session: { header: { cwd: mkdtempSync(join(tmpdir(), 'dsh-network-evidence-')) } } } }
  await openSession(tools, exec)
  const value = await tools.get('dsh_browser_network').execute({ captureBodies: true, limit: 10, includeStatic: true }, exec)
  assert.equal(value.entries.length, 3)
  assert.equal(value.entries[0].hasBodyCapture, true)
  assert.equal(value.entries[0].responseBody, undefined)
  assert.equal(value.entries[0].responseBodySnippet, '{"secret":"[redacted]"}')
  const xhrOnly = await tools.get('dsh_browser_network').execute({ source: 'xhr', includeStatic: true }, exec)
  assert.deepEqual(xhrOnly.entries.map(row => row.sequence), [3])
  const har = tools.get('dsh_browser_network').output.render({ format: 'har', includeStatic: true }, value)[0].text
  assert.match(har, /"bodyIncluded":true/)
})

test('network_request reads header parts and explains missing body capture', async () => {
  const rows = [{ sequence: 9, kind: 'fetch', method: 'GET', status: 200, url: 'https://example.test/api', requestHeadersSnippet: 'accept: application/json', responseHeadersSnippet: 'content-type: application/json' }]
  const browser = networkBrowser(rows)
  const { ctx, tools } = makeContext(browser)
  apply(ctx, { surface: 'tools' })
  const exec = { agent: { id: 'network-detail', session: { header: { cwd: mkdtempSync(join(tmpdir(), 'dsh-network-detail-')) } } } }
  await openSession(tools, exec)
  const requestHeaders = await tools.get('dsh_browser_network_request').execute({ index: 9, part: 'request-headers' }, exec)
  assert.equal(requestHeaders.entry.requestHeadersSnippet, 'accept: application/json')
  const responseHeaders = await tools.get('dsh_browser_network_request').execute({ index: 9, part: 'response-headers' }, exec)
  assert.equal(responseHeaders.entry.responseHeadersSnippet, 'content-type: application/json')
  const missingBody = await tools.get('dsh_browser_network_request').execute({ index: 9, part: 'response-body' }, exec)
  assert.match(String(missingBody.entry.bodyEvidence), /not captured/)
  const summary = await tools.get('dsh_browser_network_request').execute({ index: 9, part: 'summary' }, exec)
  assert.equal(summary.entry.sequence, 9)
  assert.equal(summary.entry.responseBody, undefined)
  const missing = await tools.get('dsh_browser_network_request').execute({ index: 99, part: 'summary' }, exec)
  assert.equal(missing.found, false)
})


test('network all reads cross-navigation CDP rows with redacted URLs and real failures', async () => {
  const browser = networkBrowser([], {
    supported: true,
    entries: [
      { requestId: 'a', navigationSeq: 1, timestamp: 1000, method: 'GET', url: 'https://example.test/api?token=secret&other=visible', resourceType: 'Fetch', status: 200, durationMs: 8, encodedDataLength: 120 },
      { requestId: 'b', navigationSeq: 2, timestamp: 2000, method: 'POST', url: 'https://example.test/submit?code=secret', resourceType: 'XHR', status: 0, durationMs: 11, failed: true, errorText: 'net::ERR_FAILED', blockedReason: 'cors' },
      { requestId: 'c', navigationSeq: 2, timestamp: 2100, method: 'GET', url: 'https://example.test/app.js', resourceType: 'Script', status: 200, durationMs: 4 },
    ],
  })
  const { ctx, tools } = makeContext(browser)
  apply(ctx, { surface: 'tools' })
  const exec = { agent: { id: 'network-cdp', session: { header: { cwd: mkdtempSync(join(tmpdir(), 'dsh-network-cdp-')) } } } }
  await openSession(tools, exec)
  const value = await tools.get('dsh_browser_network').execute({ all: true, limit: 10 }, exec)
  assert.equal(value.source, 'cdp')
  assert.equal(value.degraded, undefined)
  assert.deepEqual(value.entries.map(row => row.navigationSeq), [1, 2])
  assert.equal(JSON.stringify(value.entries).includes('secret'), false)
  assert.match(value.entries[0].url, /token=%5Bredacted%5D/)
  const filtered = await tools.get('dsh_browser_network').execute({ all: true, filter: '/api', limit: 10 }, exec)
  assert.deepEqual(filtered.entries.map(row => row.requestId), ['a'])
  const failed = await tools.get('dsh_browser_network').execute({ all: true, onlyFailed: true, limit: 10 }, exec)
  assert.equal(failed.entries.length, 1)
  assert.equal(failed.entries[0].errorText, 'net::ERR_FAILED')
  assert.equal(failed.entries[0].blockedReason, 'cors')
  const rendered = tools.get('dsh_browser_network').output.render({ all: true }, failed)[0].text
  assert.match(rendered, /net::ERR_FAILED cors/)
  assert.doesNotMatch(rendered, /^#\d+ /, 'CDP rows must not print probe detail indexes')
})

test('network all reports degraded mode explicitly when CDP history is unsupported', async () => {
  const rows = [{ sequence: 1, kind: 'fetch', method: 'GET', status: 200, url: 'https://example.test/api?token=secret', ms: 5 }]
  const browser = networkBrowser(rows)
  const { ctx, tools } = makeContext(browser)
  apply(ctx, { surface: 'tools' })
  const exec = { agent: { id: 'network-degraded', session: { header: { cwd: mkdtempSync(join(tmpdir(), 'dsh-network-degraded-')) } } } }
  await openSession(tools, exec)
  const value = await tools.get('dsh_browser_network').execute({ all: true, limit: 10 }, exec)
  assert.equal(value.degraded, true)
  assert.equal(value.source, 'probe-degraded')
  assert.match(value.degradedReason, /cross-navigation CDP history is unavailable/)
  assert.equal(value.entries.length, 1)
  assert.equal(JSON.stringify(value.entries).includes('secret'), false)
  const rendered = tools.get('dsh_browser_network').output.render({ all: true }, value)[0].text
  assert.match(rendered, /^Degraded network history:/)
})
