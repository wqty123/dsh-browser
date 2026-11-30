import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { handleCredentialsRequest } from '../src/browser-electron/credential-vault-route.ts'
import { GUEST_ROUTE } from '../assets/browser-policy.mjs'

function exchange(body, referer) {
  const request = Readable.from([JSON.stringify(body)])
  request.method = 'POST'
  request.url = '/dsh-builtin-browser/credentials'
  request.headers = {
    host: '127.0.0.1:43123',
    origin: 'http://127.0.0.1:43123',
    referer,
    'user-agent': 'Mozilla/5.0 test',
    'accept-language': 'en-US',
  }
  request.socket = { remoteAddress: '127.0.0.1' }
  const response = { status: 0, text: '',
    writeHead(status) { this.status = status; return this },
    end(text = '') { this.text = String(text) } }
  return { request, response }
}

function vault() {
  const calls = []
  return { calls, vault: {
    list: () => [], protection: () => 'test',
    add: async entry => { calls.push(entry); return { id: 'one', ...entry, password: undefined } },
    update: async () => ({}), remove: async () => true,
    use: async () => ({ username: 'u', password: 'p' }),
  } }
}

test('credential mutations require browser chrome rather than a proxied guest document', async () => {
  const body = { action: 'add', origin: 'https://example.com', username: 'user', password: 'secret' }
  const guest = exchange(body, `http://127.0.0.1:43123${GUEST_ROUTE}?u=https%3A%2F%2Fexample.com%2F`)
  const first = vault()
  await handleCredentialsRequest(guest.request, guest.response, async () => first.vault)
  assert.equal(guest.response.status, 403)
  assert.equal(first.calls.length, 0)

  const chrome = exchange(body, 'http://127.0.0.1:43123/settings')
  const second = vault()
  await handleCredentialsRequest(chrome.request, chrome.response, async () => second.vault)
  assert.equal(chrome.response.status, 200)
  assert.equal(second.calls.length, 1)
})
