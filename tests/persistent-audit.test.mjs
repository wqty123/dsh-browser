import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PersistentAuditStore } from '../lib/browser-electron/persistent-audit.js'
import { InvocationLedger } from '../lib/browser/invocation.js'
import { handleSettingsRequest } from '../lib/browser-electron/entry-settings-routes.js'
import { SettingsStore } from '../lib/browser-electron/settings-store.js'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'

function receipt(tool = 'dsh_browser_snapshot', outcome = 'ok') {
  return {
    schema: 'dsh.browser.action-receipt/v1',
    traceId: crypto.randomUUID(),
    tool,
    owner: 'owner',
    session: 'session',
    carrier: 'carrier',
    pageBefore: { frameId: 'frame', loaderId: 'one', url: 'https://example.test' },
    pageAfter: { frameId: 'frame', loaderId: 'two', url: 'https://example.test' },
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    outcome,
  }
}

function storeFile() {
  return join(mkdtempSync(join(tmpdir(), 'dsh-audit-')), 'audit.jsonl')
}

test('persistent audit receipts survive reloads and corrupt tails without sensitive payloads', () => {
  const file = storeFile()
  const first = receipt('dsh_browser_download')
  const second = receipt('dsh_browser_snapshot', 'error')
  const store = new PersistentAuditStore(file)
  store.append(first)
  store.append(second)
  writeFileSync(file, readFileSync(file, 'utf8') + '{"truncated"')
  const reopened = new PersistentAuditStore(file)
  assert.deepEqual(reopened.list().map(row => row.traceId), [first.traceId, second.traceId])
  assert.equal(reopened.list()[1].outcome, 'error')
  assert.equal(reopened.list()[0].pageAfter.url, 'https://example.test')
  assert.doesNotMatch(JSON.stringify(reopened.list()), /password|cookie|secret-value|page-body/i)
})

test('persistent audit retention keeps the newest bounded entries', () => {
  const file = storeFile()
  const store = new PersistentAuditStore(file, { maxEntries: 2, maxAgeDays: 30 })
  const rows = [receipt(), receipt(), receipt(), receipt()]
  for (const row of rows) {
    store.append(row)
    store.prune()
  }
  assert.deepEqual(store.list().map(row => row.traceId), rows.slice(-2).map(row => row.traceId))
})


test('forwarded callers cannot change audit persistence or retention settings', async () => {
  const settings = new SettingsStore(join(mkdtempSync(join(tmpdir(), 'dsh-audit-settings-')), 'settings.json'))
  const server = createServer((req, res) => void handleSettingsRequest(req, res, settings))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const port = server.address().port
    const write = async forwarded => await new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1', port, path: '/settings', method: 'PUT',
        headers: {
          'content-type': 'application/json',
          origin: `http://127.0.0.1:${port}`,
          'sec-fetch-site': 'same-origin',
          ...forwarded ? { 'x-forwarded-for': '203.0.113.8' } : {},
        },
      }, resolve)
      req.end(JSON.stringify({ audit: { persist: true, maxEntries: 10 } }))
      req.on('error', reject)
    })
    const remote = await write(true)
    assert.equal(remote.statusCode, 403)
    assert.equal(settings.get().audit.persist, false)
    const local = await write(false)
    assert.equal(local.statusCode, 200)
    assert.equal(settings.get().audit.persist, true)
    assert.equal(settings.get().audit.maxEntries, 10)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('a crash-truncated tail cannot swallow the next completed receipt', () => {
  const file = storeFile()
  const store = new PersistentAuditStore(file)
  writeFileSync(file, '{"traceId":"incomplete"')
  const completed = receipt()
  store.append(completed)
  assert.deepEqual(store.list().map(row => row.traceId), [completed.traceId])
})

test('clear removes durable evidence and invocation persistence is best-effort', () => {
  const file = storeFile()
  const store = new PersistentAuditStore(file)
  store.append(receipt())
  assert.equal(existsSync(file), true)
  assert.equal(store.clear(), true)
  assert.equal(existsSync(file), false)
  assert.deepEqual(store.list(), [])

  const ledger = new InvocationLedger()
  const seen = []
  ledger.setPersistence(value => seen.push(value))
  const running = ledger.begin({ tool: 'dsh_browser_snapshot', owner: 'owner' })
  const finished = ledger.finish(running, 'ok')
  assert.deepEqual(seen, [finished])
  ledger.setPersistence(() => { throw new Error('disk full') })
  const next = ledger.begin({ tool: 'dsh_browser_snapshot', owner: 'owner' })
  assert.doesNotThrow(() => ledger.finish(next, 'ok'))
})
