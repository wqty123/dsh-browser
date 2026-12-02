import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { browserAudit } from '../lib/browser/audit.js'
import { browserInvocations, InvocationLedger } from '../lib/browser/invocation.js'
import { handleAudit } from '../lib/browser-electron/audit-route.js'

beforeEach(() => {
  browserAudit.clear()
  browserAudit.setEnabled(true)
  browserInvocations.clear()
})

async function call(method, body, headers = {}, deps) {
  const server = createServer((req, res) => handleAudit(req, res, deps))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    const response = await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: address.port, path: '/dsh-builtin-browser/audit', method,
        headers: { 'user-agent': 'Mozilla/5.0 test', 'accept-language': 'en', 'content-type': 'application/json', ...headers },
      }, resolve)
      req.end(body === undefined ? undefined : JSON.stringify(body))
      req.on('error', reject)
    })
    let text = ''
    for await (const chunk of response) text += chunk
    return { status: response.statusCode, text, json: text === '' ? undefined : JSON.parse(text) }
  } finally {
    server.close()
    await once(server, 'close')
  }
}

function finish(tool, outcome = 'ok') {
  const receipt = browserInvocations.begin({ tool, owner: 'owner', session: 'session', carrier: 'carrier', policyRevision: 'policy', executionRevision: 'execution' })
  return browserInvocations.finish(receipt, outcome)
}

test('download auth takeover and reference completions become metadata-only audit events', () => {
  finish('dsh_browser_download')
  finish('dsh_browser_auth', 'error')
  finish('dsh_browser_request_takeover')
  finish('dsh_browser_reference_capture')
  finish('dsh_browser_snapshot')
  const kinds = browserAudit.list().map(event => event.kind)
  assert.deepEqual(kinds, ['download', 'auth', 'takeover', 'reference'])
  assert.equal(browserAudit.list().every(event => event.traceId && event.owner === 'owner' && event.session === 'session'), true)
  assert.equal(browserAudit.list()[1].outcome, 'error')
  assert.equal(browserAudit.list()[0].executionRevision, 'execution')
  assert.doesNotMatch(JSON.stringify(browserAudit.list()), /cookie|password|secret-value|page-body/i)
})

test('the audit route exports diagnostics and can disable future recording without deleting receipts', async () => {
  finish('dsh_browser_download')
  const before = await call('GET')
  assert.equal(before.status, 200)
  assert.equal(before.json.audit.schema, 'dsh.browser.audit-export/v1')
  assert.equal(before.json.audit.enabled, true)
  assert.equal(before.json.audit.events.length, 1)
  assert.equal(before.json.audit.receipts.length, 1)
  assert.deepEqual(before.json.audit.dropped, { events: 0, receipts: 0 })

  const disabled = await call('POST', { enabled: false })
  assert.equal(disabled.status, 200)
  finish('dsh_browser_auth')
  assert.equal(browserAudit.list().length, 1)
  assert.equal(browserInvocations.list().length, 2)

  const enabled = await call('POST', { enabled: true })
  assert.equal(enabled.status, 200)
  finish('dsh_browser_reference_capture')
  assert.equal(browserAudit.list().length, 2)
})

test('the audit route clears retained events and rejects malformed writes and foreign metadata', async () => {
  finish('dsh_browser_download')
  const cleared = await call('DELETE')
  assert.equal(cleared.status, 200)
  assert.equal(browserAudit.list().length, 0)
  assert.equal(browserInvocations.list().length, 0, 'clearing audit evidence clears exported invocation receipts too')

  assert.equal((await call('POST', {})).status, 400)
  assert.equal((await call('PUT', { enabled: true })).status, 405)
})

test('bounded ledgers report dropped diagnostic counts', () => {
  const receipts = new InvocationLedger(1)
  const first = receipts.begin({ tool: 'dsh_browser_snapshot', owner: 'owner' })
  receipts.finish(first, 'ok')
  const second = receipts.begin({ tool: 'dsh_browser_snapshot', owner: 'owner' })
  receipts.finish(second, 'ok')
  assert.equal(receipts.droppedCount, 1)
  assert.equal(browserAudit.export(receipts.list(), receipts.droppedCount).dropped.receipts, 1)
})

test('the audit route exports durable receipts once and clears them explicitly', async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { PersistentAuditStore } = await import('../lib/browser-electron/persistent-audit.js')
  const store = new PersistentAuditStore(join(mkdtempSync(join(tmpdir(), 'dsh-audit-route-')), 'audit.jsonl'))
  const running = browserInvocations.begin({ tool: 'dsh_browser_download', owner: 'owner', session: 'session' })
  const finished = browserInvocations.finish(running, 'ok')
  store.append(finished)
  const exported = await call('GET', undefined, {}, { persistent: store })
  assert.equal(exported.status, 200)
  assert.equal(exported.json.audit.receipts.filter(row => row.traceId === finished.traceId).length, 1, 'durable and memory copies are deduplicated')
  assert.equal(exported.json.audit.events.filter(row => row.traceId === finished.traceId).length, 1)
  browserInvocations.clear()
  browserAudit.clear()
  const forwarded = await call('GET', undefined, { 'x-forwarded-for': '203.0.113.8' }, { persistent: store })
  assert.equal(forwarded.status, 200)
  assert.equal(forwarded.json.audit.receipts.length, 0, 'forwarded callers do not receive cross-session durable evidence')
  const durableOnly = await call('GET', undefined, {}, { persistent: store })
  assert.equal(durableOnly.json.audit.receipts.length, 1, 'durable evidence survives process memory')
  assert.equal(durableOnly.json.audit.events.length, 1)
  const cleared = await call('DELETE', undefined, {}, { persistent: store })
  assert.equal(cleared.status, 200)
  assert.deepEqual(store.list(), [])
})

test('forwarded callers cannot disable or clear audit evidence', async () => {
  finish('dsh_browser_download')
  for (const method of ['POST', 'DELETE']) {
    const body = method === 'POST' ? { enabled: false } : undefined
    const response = await call(method, body, { 'x-forwarded-for': '203.0.113.8' })
    assert.equal(response.status, 403)
  }
  assert.equal(browserAudit.isEnabled(), true)
  assert.equal(browserAudit.list().length, 1)
})
