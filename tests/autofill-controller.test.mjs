import test from 'node:test'
import assert from 'node:assert/strict'
import { handleAutofillMessage } from '../src/client/browser/autofill-controller.ts'
import { AUTOFILL_PROFILE_ROUTE } from '../assets/browser-policy.mjs'

function context(deliveries) {
  return {
    owner: 'owner',
    pageId: 'page',
    url: 'https://example.test/form',
    token: 'token',
    deliver: message => deliveries.push(message),
  }
}

test('sidebar profile queries, records and deletes through the isolated profile route', async t => {
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? 'GET', body: options.body })
    return {
      ok: true,
      json: async () => ({ ok: true, entries: [{ id: 'one', value: 'person@example.test' }] }),
    }
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const deliveries = []
  const ctx = context(deliveries)

  await handleAutofillMessage(ctx, { token: 'token', kind: 'query', context: 'profile', profileKind: 'email', requestId: 7 })
  assert.equal(calls[0].url, `${AUTOFILL_PROFILE_ROUTE}?kind=email`)
  assert.deepEqual(deliveries[0], { token: 'token', kind: 'profile', requestId: 7, entries: [{ id: 'one', value: 'person@example.test' }] })

  await handleAutofillMessage(ctx, { token: 'token', kind: 'profile-record', entries: [{ kind: 'email', value: 'person@example.test' }] })
  assert.equal(calls[1].method, 'POST')
  assert.equal(calls[1].url, AUTOFILL_PROFILE_ROUTE)
  assert.deepEqual(JSON.parse(calls[1].body), { entries: [{ kind: 'email', value: 'person@example.test' }] })

  await handleAutofillMessage(ctx, { token: 'token', kind: 'profile-delete', id: 'a b' })
  assert.equal(calls[2].method, 'DELETE')
  assert.equal(calls[2].url, `${AUTOFILL_PROFILE_ROUTE}?id=a%20b`)
})

test('sidebar profile messages ignore unsupported field kinds', async t => {
  const originalFetch = globalThis.fetch
  let requested = 0
  globalThis.fetch = async () => {
    requested += 1
    return { ok: true, json: async () => ({ ok: true, entries: [] }) }
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const deliveries = []
  await handleAutofillMessage(context(deliveries), { token: 'token', kind: 'query', context: 'profile', profileKind: 'password', requestId: 1 })
  assert.equal(requested, 0)
  assert.equal(deliveries.length, 0)
})


test('fill requests require the protocol token and a trusted user gesture', async t => {
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    const body = JSON.parse(String(options.body ?? '{}'))
    if (body.action === 'prepare-use') return { ok: true, json: async () => ({ ok: true, token: 'fill-token' }) }
    return { ok: true, json: async () => ({ ok: true, credential: { username: 'alice', password: 'secret' } }) }
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const deliveries = []
  const ctx = context(deliveries)
  await handleAutofillMessage(ctx, { token: 'forged', kind: 'fill', id: 'one', userGesture: true, requestId: 1 })
  await handleAutofillMessage(ctx, { token: 'token', kind: 'fill', id: 'one', requestId: 2 })
  assert.equal(calls.length, 0)
  assert.equal(deliveries.length, 0)

  await handleAutofillMessage(ctx, { token: 'token', kind: 'fill', id: 'one', userGesture: true, requestId: 3 })
  assert.equal(calls.length, 2)
  assert.equal(deliveries.at(-1).kind, 'fill')
  assert.equal(deliveries.at(-1).password, 'secret')
})
