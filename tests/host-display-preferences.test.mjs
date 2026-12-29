import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DisplayPreferencesStore, displayPreferencesPath } from '../src/host/display-preferences-store.ts'
import { handleDisplayPreferencesRequest } from '../src/browser-electron/display-preferences-route.ts'

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-display-preferences-'))
  const file = join(dir, 'display-preferences.json')
  return { dir, file, store: new DisplayPreferencesStore(file) }
}

test('the host store persists clamped per-origin preferences across instances', () => {
  const { dir, file, store } = tempStore()
  try {
    assert.deepEqual(store.list(), {})
    assert.deepEqual(store.patch('https://example.com/path', { zoom: 99, mobileUa: true }), { zoom: 3, mobileUa: true })
    assert.deepEqual(store.patch('https://other.example', { zoom: 0 }), { zoom: 0.5, mobileUa: false })
    assert.deepEqual(new DisplayPreferencesStore(file).list(), {
      'https://example.com': { zoom: 3, mobileUa: true },
      'https://other.example': { zoom: 0.5, mobileUa: false },
    })
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      version: 1,
      origins: {
        'https://example.com': { zoom: 3, mobileUa: true },
        'https://other.example': { zoom: 0.5, mobileUa: false },
      },
    })
    assert.equal(displayPreferencesPath().endsWith(join('dsh-builtin-browser-host', 'display-preferences.json')), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the host store rejects invalid input and tolerates corrupt documents', () => {
  const { dir, file, store } = tempStore()
  try {
    assert.throws(() => store.patch('file:///tmp/a', { zoom: 2 }), /http\(s\) origin/)
    assert.throws(() => store.patch('https://example.com', { zoom: 'huge' }), /zoom must be a finite number/)
    assert.throws(() => store.patch('https://example.com', { nope: 1 }), /unsupported display preference field/)
    assert.throws(() => store.merge({ 'not an origin': { zoom: 2 } }), /invalid origin/)
    writeFileSync(file, 'not json')
    assert.deepEqual(new DisplayPreferencesStore(file).list(), {})
    writeFileSync(file, JSON.stringify({
      version: 1,
      origins: {
        'https://ok.example': { zoom: 1.5, mobileUa: true },
        'file:///x': { zoom: 2 },
        'https://bad.example': { zoom: 'x' },
      },
    }))
    assert.deepEqual(new DisplayPreferencesStore(file).list(), {
      'https://ok.example': { zoom: 1.5, mobileUa: true },
      'https://bad.example': { zoom: 1, mobileUa: false },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the host store merges a migration batch', () => {
  const { dir, file, store } = tempStore()
  try {
    store.merge({
      'https://a.example': { zoom: 1.25, mobileUa: true },
      'https://b.example': { zoom: 0.8 },
    })
    assert.deepEqual(new DisplayPreferencesStore(file).list(), {
      'https://a.example': { zoom: 1.25, mobileUa: true },
      'https://b.example': { zoom: 0.8, mobileUa: false },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function withRoute(store, run) {
  const server = createServer((req, res) => void handleDisplayPreferencesRequest(req, res, store))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const origin = `http://127.0.0.1:${address.port}`
  const call = async ({ method = 'GET', headers = {}, body } = {}) => {
    const response = await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port: address.port,
        path: '/dsh-builtin-browser/display-preferences',
        method,
        headers: { host: `127.0.0.1:${address.port}`, ...headers },
      }, resolve)
      req.on('error', reject)
      if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body))
      req.end()
    })
    let text = ''
    for await (const chunk of response) text += chunk
    return { status: response.statusCode, json: text === '' ? undefined : JSON.parse(text) }
  }
  try {
    return await run(call, origin)
  } finally {
    server.close()
    await once(server, 'close')
  }
}

test('the display preferences route reads, writes and refuses cross-origin writes', async () => {
  const { dir, file, store } = tempStore()
  try {
    await withRoute(store, async (call, origin) => {
      const empty = await call()
      assert.equal(empty.status, 200)
      assert.deepEqual(empty.json, { ok: true, preferences: {} })

      const refused = await call({
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: { origin: 'https://evil.example', patch: { zoom: 2 } },
      })
      assert.equal(refused.status, 403)
      assert.deepEqual(store.list(), {})

      const sameOriginHeaders = {
        origin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      }
      const written = await call({
        method: 'PUT',
        headers: sameOriginHeaders,
        body: { origin: 'https://example.com/page', patch: { zoom: 2.5, mobileUa: true } },
      })
      assert.equal(written.status, 200)
      assert.deepEqual(written.json.preferences, { 'https://example.com': { zoom: 2.5, mobileUa: true } })

      const batch = await call({
        method: 'PUT',
        headers: sameOriginHeaders,
        body: { preferences: { 'https://migrated.example': { zoom: 1.5 } } },
      })
      assert.equal(batch.status, 200)
      assert.deepEqual(batch.json.preferences, {
        'https://example.com': { zoom: 2.5, mobileUa: true },
        'https://migrated.example': { zoom: 1.5, mobileUa: false },
      })
      assert.deepEqual(new DisplayPreferencesStore(file).list(), batch.json.preferences)

      const invalid = await call({
        method: 'PUT',
        headers: sameOriginHeaders,
        body: { origin: 'not-an-origin', patch: { zoom: 2 } },
      })
      assert.equal(invalid.status, 400)

      const both = await call({
        method: 'PUT',
        headers: sameOriginHeaders,
        body: { origin: 'https://example.com', patch: { zoom: 2 }, preferences: {} },
      })
      assert.equal(both.status, 400)

      const methodNotAllowed = await call({ method: 'DELETE', headers: sameOriginHeaders })
      assert.equal(methodNotAllowed.status, 405)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
