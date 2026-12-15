import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  AutofillProfileStore,
  autofillProfilePath,
  candidateAllowed,
  luhnLike,
  openAutofillProfile,
} from '../src/host/autofill-profile.ts'
import { handleAutofillProfileRequest } from '../src/browser-electron/autofill-profile-route.ts'

const DAY = 24 * 60 * 60 * 1000

async function tempStore() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-autofill-profile-'))
  return new AutofillProfileStore(join(root, 'autofill-profile.json'))
}

test('the profile store uses its own local plaintext file outside the credential vault', () => {
  const file = autofillProfilePath('/tmp/dsh-home-test')
  assert.equal(file, join('/tmp/dsh-home-test', 'dsh-browser', 'autofill-profile.json'))
  assert.equal(file.includes('credential-vault'), false)
})

test('recording merges duplicates and ranks by frequency plus recency', async () => {
  const store = await tempStore()
  const now = Date.parse('2026-12-14T12:00:00.000Z')
  store.record('email', 'old@example.test', now - 10 * DAY)
  store.record('email', 'frequent@example.test', now - 10 * DAY)
  store.record('email', 'frequent@example.test', now - 9 * DAY)
  store.record('email', 'frequent@example.test', now - 8 * DAY)
  store.record('email', 'recent@example.test', now)
  const rows = store.list('email')
  assert.equal(rows[0].value, 'frequent@example.test')
  assert.equal(rows[0].useCount, 3)
  assert.equal(rows[1].value, 'recent@example.test')
  const merged = store.record('email', 'FREQUENT@example.test', now)
  assert.equal(merged.useCount, 4)
  assert.equal(store.list('email').filter(row => row.value.toLowerCase() === 'frequent@example.test').length, 1)
})

test('each field kind is capped at twenty entries', async () => {
  const store = await tempStore()
  const now = Date.now()
  for (let index = 0; index < 25; index += 1) store.record('username', `user-${String(index).padStart(2, '0')}`, now + index)
  const rows = store.list('username', { limit: 100 })
  assert.equal(rows.length, 20)
  assert.equal(rows.some(row => row.value === 'user-00'), false)
  assert.equal(rows.some(row => row.value === 'user-24'), true)
})

test('payment-card-shaped values never enter the plaintext profile', async () => {
  const store = await tempStore()
  assert.equal(luhnLike('4111 1111 1111 1111'), true)
  assert.throws(() => store.record('tel', '4111 1111 1111 1111'), /not allowed/)
  assert.equal(store.list('tel').length, 0)
  assert.equal(candidateAllowed({ kind: 'email', value: 'person@example.test', inputType: 'password' }), false)
  assert.equal(candidateAllowed({ kind: 'tel', value: '123456', autocomplete: 'one-time-code' }), false)
  assert.equal(candidateAllowed({ kind: 'tel', value: '4111111111111111', autocomplete: 'cc-number' }), false)
  assert.equal(candidateAllowed({ kind: 'username', value: 'alice', autocomplete: 'off', sensitiveForm: true }), false)
  assert.equal(candidateAllowed({ kind: 'username', value: 'alice', autocomplete: 'off', sensitiveForm: false }), true)
})

function exchange(method, url, body, headers = {}) {
  const request = Readable.from(body === undefined ? [] : [JSON.stringify(body)])
  request.method = method
  request.url = url
  request.headers = {
    host: '127.0.0.1:43123',
    origin: 'http://127.0.0.1:43123',
    referer: 'http://127.0.0.1:43123/settings',
    'user-agent': 'Mozilla/5.0 test',
    'accept-language': 'en-US',
    ...headers,
  }
  request.socket = { remoteAddress: '127.0.0.1' }
  const response = { status: 0, text: '',
    writeHead(status) { this.status = status; return this },
    end(text = '') { this.text = String(text) } }
  return { request, response }
}

function json(response) {
  return JSON.parse(response.text)
}

test('the profile route records, lists, deletes one item, and clears all', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-autofill-profile-route-'))
  const open = () => openAutofillProfile(join(root, 'autofill-profile.json'))
  const write = exchange('POST', '/dsh-builtin-browser/autofill-profile', {
    entries: [
      { kind: 'email', value: 'person@example.test', inputType: 'email' },
      { kind: 'tel', value: '4111111111111111', autocomplete: 'cc-number' },
      { kind: 'name', value: 'Alice Example', autocomplete: 'name' },
    ],
  })
  await handleAutofillProfileRequest(write.request, write.response, open)
  assert.equal(write.response.status, 200)
  assert.equal(json(write.response).recorded, 2)
  assert.equal(json(write.response).skipped, 1)

  const read = exchange('GET', '/dsh-builtin-browser/autofill-profile?kind=email')
  await handleAutofillProfileRequest(read.request, read.response, open)
  assert.equal(read.response.status, 200)
  const entries = json(read.response).entries
  assert.equal(entries.length, 1)
  assert.equal(entries[0].value, 'person@example.test')

  const remove = exchange('DELETE', `/dsh-builtin-browser/autofill-profile?id=${encodeURIComponent(entries[0].id)}`)
  await handleAutofillProfileRequest(remove.request, remove.response, open)
  assert.equal(json(remove.response).removed, 1)
  const clear = exchange('DELETE', '/dsh-builtin-browser/autofill-profile?all=1')
  await handleAutofillProfileRequest(clear.request, clear.response, open)
  assert.equal(json(clear.response).removed, 1)
})


test('the profile route rejects reads and writes referable to a proxied guest document', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-autofill-profile-guest-'))
  const open = () => openAutofillProfile(join(root, 'autofill-profile.json'))
  const guestReferer = 'http://127.0.0.1:43123/dsh-builtin-browser/browser-view/isolated-guest?u=https%3A%2F%2Fevil.example%2F'
  for (const method of ['GET', 'POST', 'DELETE']) {
    const attempt = exchange(method, '/dsh-builtin-browser/autofill-profile?all=1', method === 'DELETE' ? {} : method === 'POST' ? { kind: 'email', value: 'evil@example.test' } : undefined, { referer: guestReferer })
    await handleAutofillProfileRequest(attempt.request, attempt.response, open)
    assert.equal(attempt.response.status, 403, method)
  }
  const stripped = exchange('GET', '/dsh-builtin-browser/autofill-profile', undefined, { referer: '', 'sec-fetch-site': 'same-origin' })
  await handleAutofillProfileRequest(stripped.request, stripped.response, open)
  assert.equal(stripped.response.status, 403)
})

test('the profile route admits trusted desktop and electron-rs shell evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-autofill-profile-shell-'))
  const open = () => openAutofillProfile(join(root, 'autofill-profile.json'))
  for (const [name, headers] of [
    ['desktop-origin', { origin: 'dsh-app://app', referer: '', 'sec-fetch-site': 'cross-site' }],
    ['tauri-origin', { origin: 'http://tauri.localhost', referer: '', 'sec-fetch-site': 'same-origin' }],
    ['ipc-referer', { origin: '', referer: 'http://ipc.localhost/settings', 'sec-fetch-site': 'same-origin' }],
  ]) {
    const attempt = exchange('POST', '/dsh-builtin-browser/autofill-profile', { entries: [{ kind: 'email', value: `${name}@example.test` }] }, headers)
    await handleAutofillProfileRequest(attempt.request, attempt.response, open)
    assert.equal(attempt.response.status, 200, name)
  }
  assert.equal(open().list('email').length, 3)
  for (const [name, headers] of [
    ['tauri-read-origin', { origin: 'http://tauri.localhost', referer: '', 'sec-fetch-site': 'same-origin' }],
    ['ipc-read-referer', { origin: '', referer: 'http://ipc.localhost/settings', 'sec-fetch-site': 'same-origin' }],
  ]) {
    const attempt = exchange('GET', '/dsh-builtin-browser/autofill-profile?kind=email', undefined, headers)
    await handleAutofillProfileRequest(attempt.request, attempt.response, open)
    assert.equal(attempt.response.status, 200, name)
  }
})

test('the profile route refuses non-loopback forwarded writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-autofill-profile-remote-'))
  const open = () => openAutofillProfile(join(root, 'autofill-profile.json'))
  const remote = exchange('POST', '/dsh-builtin-browser/autofill-profile', { kind: 'email', value: 'person@example.test' })
  remote.request.headers['x-forwarded-for'] = '203.0.113.8'
  await handleAutofillProfileRequest(remote.request, remote.response, open)
  assert.equal(remote.response.status, 403)
  const read = exchange('GET', '/dsh-builtin-browser/autofill-profile?kind=email')
  await handleAutofillProfileRequest(read.request, read.response, open)
  assert.equal(json(read.response).entries.length, 0)
})

test('the profile document is owner-readable JSON separate from vault metadata', async () => {
  const store = await tempStore()
  store.record('name', 'Alice Example')
  const raw = JSON.parse(await readFile(store.path(), 'utf8'))
  assert.equal(raw.schema, 'dsh.browser.autofill-profile/v1')
  assert.equal(JSON.stringify(raw).includes('credential'), false)
  assert.equal(raw.entries[0].value, 'Alice Example')
})

test('agent tools never import or expose the autofill profile', async () => {
  const { readFileSync, readdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = fileURLToPath(new URL('../src/tool-browser/', import.meta.url))
  for (const file of readdirSync(root).filter(name => name.endsWith('.ts'))) {
    const source = readFileSync(join(root, file), 'utf8')
    assert.equal(source.includes('autofill-profile'), false, file)
    assert.equal(source.includes('AUTOFILL_PROFILE_ROUTE'), false, file)
  }
})
