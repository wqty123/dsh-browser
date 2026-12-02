import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PersistentAuditStore } from '../lib/browser-electron/persistent-audit.js'
import { InvocationLedger } from '../lib/browser/invocation.js'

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
