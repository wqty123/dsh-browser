import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { telemetryEvent, telemetryEventFromReceipt, TelemetryStore, buildTelemetrySnapshot, validTelemetrySnapshot, TELEMETRY_SNAPSHOT_MAX_BYTES } from '../lib/browser-electron/telemetry-store.js'
import { InvocationLedger } from '../lib/browser/invocation.js'
import { handleTelemetryUpload, handleTelemetryPreview } from '../lib/browser-electron/telemetry-route.js'
import { DEFAULT_SETTINGS, resolveSettings } from '../lib/host/settings-store.js'
import worker from '../tools/telemetry-worker/index.ts'

function root() {
  return mkdtempSync(join(tmpdir(), 'dsh-telemetry-'))
}

function input(overrides = {}) {
  return {
    ts: Date.now(),
    carrier: 'builtin',
    surface: 'core',
    toolName: 'dsh_browser_snapshot',
    durationMs: 12,
    ok: true,
    outputBytes: 30,
    ...overrides,
  }
}

function memoryDb() {
  const windows = []
  const reports = []
  const statements = []
  return {
    windows,
    reports,
    statements,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              statements.push({ sql, args })
              let changes = 0
              if (sql.startsWith('INSERT INTO upload_windows')) {
                const row = windows.find(item => item.ip === args[0] && item.windowStart === args[1])
                if (!row) {
                  windows.push({ ip: args[0], windowStart: args[1], count: 1 })
                  changes = 1
                } else if (row.count < args[2]) {
                  row.count += 1
                  changes = 1
                }
              }
              if (sql.startsWith('DELETE FROM upload_windows')) {
                for (let index = windows.length - 1; index >= 0; index -= 1) if (windows[index].windowStart < args[0]) windows.splice(index, 1)
              }
              if (sql.startsWith('INSERT INTO telemetry_reports')) {
                reports.push({ reportId: args[0], receivedAt: args[1], payload: args[8] })
                changes = 1
              }
              if (sql.startsWith('DELETE FROM telemetry_reports')) {
                for (let index = reports.length - 1; index >= 0; index -= 1) if (reports[index].receivedAt < args[0]) reports.splice(index, 1)
              }
              return { meta: { changes } }
            },
            async first() {
              if (sql.startsWith('SELECT count FROM upload_windows')) return windows.find(row => row.ip === args[0] && row.windowStart === args[1])
              return undefined
            },
          }
        },
      }
    },
  }
}

async function serve(handler, path, method = 'GET', body = '', headers = {}) {
  const server = createServer((req, res) => void handler(req, res))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const port = server.address().port
    return await new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1', port, path, method,
        headers: {
          origin: `http://127.0.0.1:${port}`,
          'sec-fetch-site': 'same-origin',
          ...headers,
        },
      }, resolve)
      req.end(body)
      req.on('error', reject)
    })
  } finally {
    server.close()
    await once(server, 'close')
  }
}

function settings(overrides = {}) {
  return {
    ...DEFAULT_SETTINGS,
    telemetry: { ...DEFAULT_SETTINGS.telemetry, ...overrides },
  }
}

test('telemetry events are a strict metadata allowlist and never carry sensitive payloads', () => {
  const event = telemetryEvent(input({
    url: 'https://user:secret@example.test/private?token=secret-value',
    pageText: 'secret page body',
    cookies: 'session=secret-value',
    path: '/home/alice/private',
    arguments: { password: 'secret-value' },
    errorCode: 'ERR_STALE_REF',
    errorClass: 'stale_ref',
    staleRef: true,
  }))
  assert.ok(event)
  assert.deepEqual(Object.keys(event).sort(), [
    'artifactWritten', 'carrier', 'durationMs', 'errorClass', 'errorCode', 'ok', 'outputBytes', 'pluginVersion', 'repeatedFailure', 'staleRef', 'surface', 'takeoverTriggered', 'toolName', 'ts',
  ].sort())
  const serialized = JSON.stringify(event)
  assert.doesNotMatch(serialized, /secret-value|example\.test|page body|\/home\/alice|password/i)
  assert.match(event.ts, /T\d{2}:\d{2}:00\.000Z$/, 'timestamps are truncated to minutes')
})

test('dirty error tokens normalize before telemetry is written or aggregated', () => {
  const dirty = 'https://secret.corp.local/login?token=abc123'
  const event = telemetryEvent(input({ ok: false, errorCode: dirty, errorClass: dirty }))
  assert.ok(event)
  assert.equal(event.errorCode, 'unknown_error')
  assert.equal(event.errorClass, 'unknown_error')

  const directory = root()
  const store = new TelemetryStore(directory)
  assert.equal(store.append(input({ ok: false, errorCode: dirty, errorClass: dirty })), true)
  const today = join(directory, `events-${new Date().toISOString().slice(0, 10)}.jsonl`)
  const raw = readFileSync(today, 'utf8')
  assert.doesNotMatch(raw, /secret\.corp|abc123|\/login/)
  const [stored] = store.readEvents(7)
  assert.equal(stored.errorCode, 'unknown_error')
  assert.equal(stored.errorClass, 'unknown_error')

  const snapshot = buildTelemetrySnapshot(7, store, true)
  assert.equal(validTelemetrySnapshot(snapshot), true)
  assert.deepEqual(snapshot.topErrorCodes, [{ code: 'unknown_error', count: 1 }])
  assert.deepEqual(snapshot.topErrorClasses, [{ name: 'unknown_error', count: 1 }])
  assert.doesNotMatch(JSON.stringify(snapshot), /secret\.corp|abc123|\/login/)
})

test('legacy overlong error tokens stay counted without entering new snapshots', () => {
  const directory = root()
  mkdirSync(directory, { recursive: true })
  const event = telemetryEvent(input({ ok: false, errorCode: 'ERR_TIMEOUT', errorClass: 'timeout' }))
  const legacyCode = 'BROWSER_FETCH_JSON_MUTATION_REQUIRES_CONFIRMATION'
  assert.equal(legacyCode.length, 49)
  const legacy = { ...event, errorCode: legacyCode, errorClass: 'legacy.error-class' }
  writeFileSync(join(directory, `events-${new Date().toISOString().slice(0, 10)}.jsonl`), `${JSON.stringify(legacy)}\n`, { mode: 0o600 })

  const store = new TelemetryStore(directory)
  const events = store.readEvents(7)
  assert.equal(events.length, 1)
  assert.equal(events[0].errorCode, 'unknown_error')
  assert.equal(events[0].errorClass, 'unknown_error')
  const snapshot = buildTelemetrySnapshot(7, store, true)
  assert.equal(snapshot.totalCalls, 1)
  assert.equal(validTelemetrySnapshot(snapshot), true)
  assert.deepEqual(snapshot.topErrorCodes, [{ code: 'unknown_error', count: 1 }])
})

test('finished invocation receipts project only the fixed telemetry skeleton', () => {
  const ledger = new InvocationLedger()
  const running = ledger.begin({
    tool: 'dsh_browser_click',
    owner: 'owner',
    session: 'session',
    carrier: 'system',
    surface: 'core',
    takeoverTriggered: false,
  })
  const finished = ledger.finish(running, 'error', {
    errorCode: 'ERR_STALE_REF',
    errorClass: 'stale_ref',
    staleRef: true,
    repeatedFailure: true,
    outputBytes: 128,
    artifactWritten: false,
  })
  const event = telemetryEventFromReceipt(finished)
  assert.ok(event)
  assert.equal(event.toolName, 'dsh_browser_click')
  assert.equal(event.carrier, 'system')
  assert.equal(event.surface, 'core')
  assert.equal(event.ok, false)
  assert.equal(event.errorCode, 'ERR_STALE_REF')
  assert.equal(event.errorClass, 'stale_ref')
  assert.equal(event.staleRef, true)
  assert.equal(event.repeatedFailure, true)
  assert.equal(event.outputBytes, 128)
  assert.equal('owner' in event, false)
  assert.equal('session' in event, false)
})

test('telemetry recording is locally on by default and malformed sections cannot enable it', () => {
  assert.equal(resolveSettings({}).telemetry.enabled, true)
  assert.equal(resolveSettings({ telemetry: { enabled: false } }).telemetry.enabled, false)
  assert.equal(resolveSettings({ telemetry: false }).telemetry.enabled, false)
  assert.equal(resolveSettings({ telemetry: { enabled: 'true' } }).telemetry.enabled, false)
  assert.equal(resolveSettings({ telemetry: { uploadEndpoint: 'https://reports.example/v1/report' } }).telemetry.uploadEndpoint, 'https://reports.example/v1/report')
})

test('daily telemetry files prune by age and by the total size cap', () => {
  const directory = root()
  const store = new TelemetryStore(directory, { maxAgeDays: 14, maxBytes: 700 })
  assert.equal(store.append(input()), true)
  const today = join(directory, `events-${new Date().toISOString().slice(0, 10)}.jsonl`)
  assert.equal(existsSync(today), true)
  assert.equal(statSync(today).mode & 0o777, 0o600)

  const old = join(directory, 'events-2000-01-01.jsonl')
  writeFileSync(old, `${JSON.stringify(telemetryEvent(input()))}\n`, { mode: 0o600 })
  utimesSync(old, new Date(Date.now() - 20 * 86_400_000), new Date(Date.now() - 20 * 86_400_000))
  store.prune()
  assert.equal(existsSync(old), false)

  for (const [index, day] of ['2001-01-01', '2001-01-02', '2001-01-03'].entries()) {
    const file = join(directory, `events-${day}.jsonl`)
    writeFileSync(file, `${JSON.stringify(telemetryEvent(input()))}\n${'x'.repeat(300 + index * 80)}\n`)
    utimesSync(file, new Date(Date.now() - (3 - index) * 1000), new Date(Date.now() - (3 - index) * 1000))
  }
  store.prune()
  const remaining = store.files()
  assert.ok(remaining.reduce((sum, file) => sum + file.bytes, 0) <= 700, 'oldest files are pruned until the directory is capped')

  const idleDirectory = root()
  const idleStore = new TelemetryStore(idleDirectory, { maxAgeDays: 2, maxBytes: 1024 })
  writeFileSync(join(idleDirectory, 'events-2000-01-01.jsonl'), '')
  assert.equal(idleStore.files().length, 1)
  idleStore.readEvents(7)
  assert.equal(idleStore.files().length, 0, 'retention still applies when recording has stopped')
})

test('the anonymous snapshot is schema-valid and remains within the hard cap', () => {
  const directory = root()
  const store = new TelemetryStore(directory)
  for (let index = 0; index < 120; index += 1) {
    store.append(input({
      toolName: index % 2 === 0 ? 'dsh_browser_snapshot' : 'dsh_browser_click',
      durationMs: index,
      ok: index % 5 !== 0,
      errorCode: index % 5 === 0 ? 'ERR_TIMEOUT' : undefined,
      errorClass: index % 5 === 0 ? 'timeout' : undefined,
      repeatedFailure: index % 7 === 0,
    }))
  }
  const hostile = join(directory, `events-${new Date().toISOString().slice(0, 10)}.jsonl`)
  writeFileSync(hostile, `${JSON.stringify({ ...telemetryEvent(input()), toolName: 'https://user:secret@example.test/private', pageText: 'secret page body' })}\n`, { flag: 'a' })
  const snapshot = buildTelemetrySnapshot(7, store, true)
  assert.equal(validTelemetrySnapshot(snapshot), true)
  assert.equal(snapshot.totalCalls, 120)
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= TELEMETRY_SNAPSHOT_MAX_BYTES)
  assert.equal(snapshot.perTool.dsh_browser_snapshot.total, 60)
  assert.doesNotMatch(JSON.stringify(snapshot), /secret|example\.test|page body/i)
  assert.equal(snapshot.perTool.dsh_browser_snapshot.p95Ms >= snapshot.perTool.dsh_browser_snapshot.p50Ms, true)

  const crowded = new TelemetryStore(root())
  for (let index = 0; index < 220; index += 1) crowded.append(input({ toolName: `dsh_browser_tool_${String(index).padStart(3, '0')}` }))
  const capped = buildTelemetrySnapshot(7, crowded, true)
  assert.equal(capped.truncated, true)
  assert.equal(validTelemetrySnapshot(capped), true)
  assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= TELEMETRY_SNAPSHOT_MAX_BYTES)
})

test('manual upload is explicit, validates the endpoint, and degrades cleanly when offline', async () => {
  const directory = root()
  const store = new TelemetryStore(directory)
  store.append(input())
  const unconfigured = await serve((req, res) => void handleTelemetryUpload(req, res, { settings: () => settings({ uploadEndpoint: '' }), store }), '/upload', 'POST')
  assert.equal(unconfigured.statusCode, 400)

  const unreachable = await serve((req, res) => void handleTelemetryUpload(req, res, {
    settings: () => settings({ uploadEndpoint: 'https://reports.example/v1/report' }),
    store,
    fetcher: async () => { throw new Error('offline') },
  }), '/upload', 'POST')
  assert.equal(unreachable.statusCode, 502)

  let invalidProxyCalls = 0
  const invalidProxy = await serve((req, res) => void handleTelemetryUpload(req, res, {
    settings: () => ({
      ...DEFAULT_SETTINGS,
      telemetry: { ...DEFAULT_SETTINGS.telemetry, uploadEndpoint: 'https://reports.example/v1/report' },
      network: { ...DEFAULT_SETTINGS.network, webFetchProxyUrl: 'not-a-url' },
    }),
    store,
    fetcher: async () => { invalidProxyCalls += 1; throw new Error('must not fetch') },
  }), '/upload', 'POST')
  assert.equal(invalidProxy.statusCode, 502)
  assert.equal(invalidProxyCalls, 0, 'an invalid configured proxy fails closed instead of direct egress')

  let calls = 0
  const uploaded = await serve((req, res) => void handleTelemetryUpload(req, res, {
    settings: () => settings({ uploadEndpoint: 'https://reports.example/v1/report' }),
    store,
    fetcher: async (_url, init) => {
      calls += 1
      assert.equal(init.redirect, 'manual')
      const payload = JSON.parse(init.body)
      assert.equal(validTelemetrySnapshot(payload), true)
      assert.doesNotMatch(init.body, /secret|cookie|password|url|hostname/i)
      return { ok: true, status: 200, async json() { return { reportId: 'report-1' } } }
    },
  }), '/upload', 'POST')
  assert.equal(uploaded.statusCode, 200)
  assert.equal(calls, 1, 'exactly one request is made for one explicit click')

  let remotePrefixCalls = 0
  const remotePrefix = await serve((req, res) => void handleTelemetryUpload(req, res, {
    settings: () => settings({ uploadEndpoint: 'http://127.example.com/v1/report' }),
    store,
    fetcher: async () => { remotePrefixCalls += 1; throw new Error('must not fetch') },
  }), '/upload', 'POST')
  assert.equal(remotePrefix.statusCode, 400, 'a DNS name that merely starts with 127 is not a loopback literal')
  assert.equal(remotePrefixCalls, 0)

  const localhostAlias = await serve((req, res) => void handleTelemetryUpload(req, res, {
    settings: () => settings({ uploadEndpoint: 'http://collector.localhost/v1/report' }),
    store,
    fetcher: async () => { throw new Error('must not fetch') },
  }), '/upload', 'POST')
  assert.equal(localhostAlias.statusCode, 400, 'plaintext .localhost aliases are not trusted as loopback without resolution proof')

  const ipv6 = await serve((req, res) => void handleTelemetryUpload(req, res, {
    settings: () => settings({ uploadEndpoint: 'http://[::1]:9876/v1/report' }),
    store,
    fetcher: async () => ({ ok: true, status: 200, async json() { return { reportId: 'local' } } }),
  }), '/upload', 'POST')
  assert.equal(ipv6.statusCode, 200)

  const priorHttpProxy = process.env.HTTP_PROXY
  process.env.HTTP_PROXY = 'http://127.0.0.1:9'
  try {
    const localWithInheritedProxy = await serve((req, res) => void handleTelemetryUpload(req, res, {
      settings: () => settings({ uploadEndpoint: 'http://127.0.0.1:9876/v1/report' }),
      store,
      fetcher: async (_url, init) => {
        assert.equal(init.dispatcher, undefined, 'inherited proxies do not carry loopback uploads off the device')
        return { ok: true, status: 200, async json() { return { reportId: 'loopback' } } }
      },
    }), '/upload', 'POST')
    assert.equal(localWithInheritedProxy.statusCode, 200)
  } finally {
    if (priorHttpProxy === undefined) delete process.env.HTTP_PROXY
    else process.env.HTTP_PROXY = priorHttpProxy
  }
})

test('proxied manual upload closes its dispatcher on success and failure', async () => {
  for (const succeed of [true, false]) {
    const directory = root()
    const store = new TelemetryStore(directory)
    store.append(input())
    let closes = 0
    const response = await serve((req, res) => void handleTelemetryUpload(req, res, {
      settings: () => ({
        ...DEFAULT_SETTINGS,
        telemetry: { ...DEFAULT_SETTINGS.telemetry, uploadEndpoint: 'https://reports.example/v1/report' },
        network: { ...DEFAULT_SETTINGS.network, webFetchProxyUrl: 'http://127.0.0.1:9' },
      }),
      store,
      fetcher: async (_url, init) => {
        assert.ok(init.dispatcher, 'a proxied upload uses an explicit dispatcher')
        assert.equal(typeof init.dispatcher.close, 'function')
        init.dispatcher.close = async () => { closes += 1 }
        if (!succeed) throw new Error('offline')
        return { ok: true, status: 200, async json() { return { reportId: 'proxied' } } }
      },
    }), '/upload', 'POST')
    assert.equal(response.statusCode, succeed ? 200 : 502)
    assert.equal(closes, 1)
  }
})

test('preview exposes the exact payload and clear requires a direct local request', async () => {
  const directory = root()
  const store = new TelemetryStore(directory)
  store.append(input())
  const deps = { settings: () => settings(), store }
  const preview = await serve((req, res) => void handleTelemetryPreview(req, res, deps), '/preview')
  assert.equal(preview.statusCode, 200)

  const forwarded = await serve((req, res) => void handleTelemetryPreview(req, res, deps), '/preview', 'DELETE', '', { 'x-forwarded-for': '203.0.113.8' })
  assert.equal(forwarded.statusCode, 403)
  assert.ok(store.files().length > 0)

  const local = await serve((req, res) => void handleTelemetryPreview(req, res, deps), '/preview', 'DELETE')
  assert.equal(local.statusCode, 200)
  assert.equal(store.files().length, 0)
})

function snapshot() {
  const store = new TelemetryStore(root())
  store.append(input())
  return buildTelemetrySnapshot(7, store, true)
}

test('worker validates JSON and schema in memory before touching D1 rate limits', async () => {
  for (const body of ['{not-json', JSON.stringify({ schema: 'dsh-browser.telemetry-snapshot/v1', extraUrl: 'https://secret.example' })]) {
    const db = memoryDb()
    const response = await worker.fetch(new Request('https://worker.test/v1/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.20' },
      body,
    }), { TELEMETRY_DB: db })
    assert.equal(response.status, 400)
    assert.equal(db.statements.length, 0, 'malformed scan traffic returns before any D1 read or write')
  }
})

test('worker enforces the global hourly circuit breaker', async t => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-12T08:00:00.000Z') })
  t.after(() => mock.timers.reset())
  const db = memoryDb()
  const windowStart = Math.floor(Date.now() / (60 * 60 * 1000)) * 60 * 60 * 1000
  db.windows.push({ ip: '__global__', windowStart, count: 500 })
  const response = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.21' },
    body: JSON.stringify(snapshot()),
  }), { TELEMETRY_DB: db })
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { ok: false, error: 'global-rate-limited' })
  assert.equal(db.reports.length, 0)
  assert.equal(db.windows.find(row => row.ip === '__global__').count, 500)
  assert.equal(db.statements.some(row => row.sql.startsWith('INSERT INTO upload_windows')), false, 'an exhausted global breaker is read-only')
})

test('worker deletes reports older than ninety days after storing a valid report', async t => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-12T08:00:00.000Z') })
  t.after(() => mock.timers.reset())
  const db = memoryDb()
  db.reports.push(
    { reportId: 'old', receivedAt: '2026-09-01T00:00:00.000Z', payload: '{}' },
    { reportId: 'recent', receivedAt: '2026-11-01T00:00:00.000Z', payload: '{}' },
  )
  const response = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.22' },
    body: JSON.stringify(snapshot()),
  }), { TELEMETRY_DB: db })
  assert.equal(response.status, 200)
  assert.equal(db.reports.some(row => row.reportId === 'old'), false)
  assert.equal(db.reports.some(row => row.reportId === 'recent'), true)
  assert.equal(db.reports.length, 2)
  assert.equal(db.statements.some(row => row.sql.startsWith('DELETE FROM telemetry_reports')), true)
})

test('report retention cleanup uses an indexed received_at column', () => {
  const schema = readFileSync(new URL('../tools/telemetry-worker/schema.sql', import.meta.url), 'utf8')
  assert.match(schema, /CREATE INDEX IF NOT EXISTS telemetry_reports_received_at_idx ON telemetry_reports \(received_at\)/u)
})

test('worker accepts only the strict schema and rejects unknown keys or oversized payloads', async () => {
  const directory = root()
  const store = new TelemetryStore(directory)
  store.append(input())
  const snapshot = buildTelemetrySnapshot(7, store, true)
  const db = memoryDb()
  const accepted = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
    body: JSON.stringify(snapshot),
  }), { TELEMETRY_DB: db })
  assert.equal(accepted.status, 200)
  assert.equal((await accepted.json()).ok, true)
  assert.equal(db.windows.some(row => row.ip === '203.0.113.10'), false, 'rate-limit state does not store a raw IP')

  const wrongContentType = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'cf-connecting-ip': '203.0.113.14' },
    body: JSON.stringify(snapshot),
  }), { TELEMETRY_DB: db })
  assert.equal(wrongContentType.status, 415)

  const unknown = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.11' },
    body: JSON.stringify({ ...snapshot, url: 'https://example.test/private' }),
  }), { TELEMETRY_DB: db })
  assert.equal(unknown.status, 400)

  const missingRate = structuredClone(snapshot)
  delete missingRate.rates.error
  assert.equal(validTelemetrySnapshot(missingRate), false)
  const missingRateResponse = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.15' },
    body: JSON.stringify(missingRate),
  }), { TELEMETRY_DB: db })
  assert.equal(missingRateResponse.status, 400)

  const incompleteRank = structuredClone(snapshot)
  incompleteRank.topErrorCodes = [{ count: 1 }]
  assert.equal(validTelemetrySnapshot(incompleteRank), false)
  const incompleteRankResponse = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.16' },
    body: JSON.stringify(incompleteRank),
  }), { TELEMETRY_DB: db })
  assert.equal(incompleteRankResponse.status, 400)

  const dirtyCode = structuredClone(snapshot)
  dirtyCode.topErrorCodes = [{ code: 'https:secret.corp.locallogintokenabc123', count: 1 }]
  assert.equal(validTelemetrySnapshot(dirtyCode), false)
  const dirtyCodeResponse = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.18' },
    body: JSON.stringify(dirtyCode),
  }), { TELEMETRY_DB: db })
  assert.equal(dirtyCodeResponse.status, 400)

  const dirtyClass = structuredClone(snapshot)
  dirtyClass.topErrorClasses = [{ name: '/tmp/secret-error', count: 1 }]
  assert.equal(validTelemetrySnapshot(dirtyClass), false)
  const dirtyClassResponse = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.19' },
    body: JSON.stringify(dirtyClass),
  }), { TELEMETRY_DB: db })
  assert.equal(dirtyClassResponse.status, 400)

  const oversized = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(33 * 1024), 'cf-connecting-ip': '203.0.113.12' },
    body: ' '.repeat(33 * 1024),
  }), { TELEMETRY_DB: db })
  assert.equal(oversized.status, 413)

  const chunkedOversized = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.17' },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(33 * 1024))
        controller.close()
      },
    }),
    duplex: 'half',
  }), { TELEMETRY_DB: db })
  assert.equal(chunkedOversized.status, 413)

  for (let index = 0; index < 5; index += 1) {
    const response = await worker.fetch(new Request('https://worker.test/v1/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.13' },
      body: JSON.stringify(snapshot),
    }), { TELEMETRY_DB: db })
    assert.equal(response.status, 200)
  }
  const limited = await worker.fetch(new Request('https://worker.test/v1/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.13' },
    body: JSON.stringify(snapshot),
  }), { TELEMETRY_DB: db })
  assert.equal(limited.status, 429)
})

test('auto-upload defaults off and an unreadable telemetry section cannot enable it', async () => {
  const { resolveSettings: resolve, DEFAULT_SETTINGS: defaults, SETTINGS_WHEN_UNREADABLE: unreadable } = await import('../lib/host/settings-store.js')
  assert.equal(defaults.telemetry.autoUpload, false)
  assert.equal(unreadable.telemetry.autoUpload, false)
  assert.equal(resolve({}).telemetry.autoUpload, false, 'absent on a legacy document stays off')
  assert.equal(resolve({ telemetry: { autoUpload: true } }).telemetry.autoUpload, true)
  assert.equal(resolve({ telemetry: { autoUpload: 'true' } }).telemetry.autoUpload, false, 'present-but-mistyped resolves to off')
  assert.equal(resolve({ telemetry: 'broken' }).telemetry.autoUpload, false, 'unreadable section resolves to off')
})

test('auto-upload is opt-in: disabled, endpointless and errorless states never send', async () => {
  const { maybeAutoUploadErrorTelemetry } = await import('../lib/browser-electron/telemetry-auto-upload.js')
  const directory = root()
  const store = new TelemetryStore(directory)
  store.append(input({ ok: false, errorCode: 'BROWSER_GONE', errorClass: 'BrowserError' }))
  let posts = 0
  const fetcher = async () => { posts += 1; return { ok: true, json: async () => ({ reportId: 'r1' }) } }
  const base = { store, fetcher, stateFile: join(directory, 'state.json') }

  assert.equal(await maybeAutoUploadErrorTelemetry(settings({ autoUpload: false, uploadEndpoint: 'https://telemetry.example.test/v1/report' }), base), 'disabled')
  assert.equal(await maybeAutoUploadErrorTelemetry(settings({ enabled: false, autoUpload: true, uploadEndpoint: 'https://telemetry.example.test/v1/report' }), base), 'disabled')
  assert.equal(await maybeAutoUploadErrorTelemetry(settings({ autoUpload: true, uploadEndpoint: '' }), base), 'no-endpoint')
  const emptyStore = new TelemetryStore(root())
  assert.equal(await maybeAutoUploadErrorTelemetry(settings({ autoUpload: true, uploadEndpoint: 'https://telemetry.example.test/v1/report' }), { ...base, store: emptyStore }), 'no-errors')
  assert.equal(posts, 0, 'nothing was sent in any refused state')
})

test('auto-upload sends the strict snapshot once, then throttles and deduplicates', async () => {
  const { maybeAutoUploadErrorTelemetry, AUTO_UPLOAD_MIN_INTERVAL_MS } = await import('../lib/browser-electron/telemetry-auto-upload.js')
  const directory = root()
  const store = new TelemetryStore(directory)
  store.append(input({ ok: false, errorCode: 'BROWSER_GONE', errorClass: 'BrowserError' }))
  const bodies = []
  const fetcher = async (url, init) => { bodies.push(String(init.body)); return { ok: true, json: async () => ({ reportId: 'r1' }) } }
  let clock = 1_000_000
  const base = { store, fetcher, stateFile: join(directory, 'state.json'), now: () => clock }
  const cfg = settings({ autoUpload: true, uploadEndpoint: 'https://telemetry.example.test/v1/report' })

  assert.equal(await maybeAutoUploadErrorTelemetry(cfg, base), 'uploaded')
  assert.equal(bodies.length, 1)
  const sent = JSON.parse(bodies[0])
  assert.equal(validTelemetrySnapshot(sent), true, 'the automatic upload is the same strict schema as the manual one')
  assert.ok(!('url' in sent) && !('args' in sent), 'no sensitive fields')

  clock += 1000
  assert.equal(await maybeAutoUploadErrorTelemetry(cfg, base), 'throttled', 'inside the one-hour window')

  clock += AUTO_UPLOAD_MIN_INTERVAL_MS
  assert.equal(await maybeAutoUploadErrorTelemetry(cfg, base), 'deduplicated', 'same error pattern is not reported again')
  assert.equal(bodies.length, 1)

  store.append(input({ ok: false, errorCode: 'BROWSER_TIMEOUT', errorClass: 'BrowserError', toolName: 'dsh_browser_click' }))
  assert.equal(await maybeAutoUploadErrorTelemetry(cfg, base), 'uploaded', 'a changed error pattern uploads again')
  assert.equal(bodies.length, 2)

  clock += AUTO_UPLOAD_MIN_INTERVAL_MS
  const relocated = settings({ autoUpload: true, uploadEndpoint: 'https://other-collector.example.test/v1/report' })
  assert.equal(await maybeAutoUploadErrorTelemetry(relocated, base), 'uploaded', 'a changed endpoint is not deduplicated against the old collector')
  assert.equal(bodies.length, 3)
})

test('concurrent auto-uploads in one process collapse to a single send', async () => {
  const { maybeAutoUploadErrorTelemetry } = await import('../lib/browser-electron/telemetry-auto-upload.js')
  const directory = root()
  const store = new TelemetryStore(directory)
  store.append(input({ ok: false, errorCode: 'BROWSER_GONE', errorClass: 'BrowserError' }))
  let posts = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const fetcher = async () => { await gate; posts += 1; return { ok: true, json: async () => ({}) } }
  const base = { store, fetcher, stateFile: join(directory, 'state.json') }
  const cfg = settings({ autoUpload: true, uploadEndpoint: 'https://telemetry.example.test/v1/report' })
  const first = maybeAutoUploadErrorTelemetry(cfg, base)
  const second = maybeAutoUploadErrorTelemetry(cfg, base)
  release()
  const outcomes = await Promise.all([first, second])
  assert.deepEqual(outcomes.sort(), ['throttled', 'uploaded'], 'the overlapping call is refused instead of doubling the upload')
  assert.equal(posts, 1)
})

test('auto-upload state survives restart and failed sends do not consume the throttle', async () => {
  const { maybeAutoUploadErrorTelemetry } = await import('../lib/browser-electron/telemetry-auto-upload.js')
  const directory = root()
  const store = new TelemetryStore(directory)
  store.append(input({ ok: false, errorCode: 'BROWSER_GONE', errorClass: 'BrowserError' }))
  const stateFile = join(directory, 'state.json')
  const cfg = settings({ autoUpload: true, uploadEndpoint: 'https://telemetry.example.test/v1/report' })
  let clock = 5_000_000

  const failing = async () => { throw new Error('offline') }
  assert.equal(await maybeAutoUploadErrorTelemetry(cfg, { store, fetcher: failing, stateFile, now: () => clock }), 'failed')
  assert.equal(existsSync(stateFile), false, 'a failed upload leaves no throttle state behind')

  let posts = 0
  const fetcher = async () => { posts += 1; return { ok: true, json: async () => ({}) } }
  assert.equal(await maybeAutoUploadErrorTelemetry(cfg, { store, fetcher, stateFile, now: () => clock }), 'uploaded')
  assert.equal(await maybeAutoUploadErrorTelemetry(cfg, { store, fetcher, stateFile, now: () => clock + 60_000 }), 'throttled', 'a fresh process reading the same state file is still throttled')
  assert.equal(posts, 1)
})
