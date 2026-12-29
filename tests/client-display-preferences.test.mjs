import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  hydrateDisplayPreferences,
  originDisplayPreference,
  resetDisplayPreferencesForTests,
  subscribeDisplayPreferences,
  writeOriginDisplayPreference,
} from '../src/client/browser/display-preferences.ts'

const STORAGE_KEY = 'dsh-builtin-browser.display-preferences.v1'

function storageMock() {
  const values = new Map()
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)) },
    removeItem: key => { values.delete(key) },
  }
  return values
}

test('display preferences persist zoom and mobile layout by exact origin', () => {
  const values = storageMock()
  resetDisplayPreferencesForTests()
  assert.deepEqual(originDisplayPreference('https://example.com/path'), { zoom: 1, mobileUa: false })
  writeOriginDisplayPreference('https://example.com/path', { zoom: 1.234, mobileUa: true })
  writeOriginDisplayPreference('https://other.example/', { zoom: 0.5 })
  assert.deepEqual(originDisplayPreference('https://example.com/another'), { zoom: 1.23, mobileUa: true })
  assert.deepEqual(originDisplayPreference('https://other.example/'), { zoom: 0.5, mobileUa: false })
  assert.equal(values.size, 1)
  writeOriginDisplayPreference('https://example.com/', { zoom: 99 })
  assert.equal(originDisplayPreference('https://example.com/').zoom, 3)
  writeOriginDisplayPreference('https://example.com/', { zoom: 0 })
  assert.equal(originDisplayPreference('https://example.com/').zoom, 0.5)
})

test('display preferences ignore non-page URLs and corrupt stored data', () => {
  const values = storageMock()
  resetDisplayPreferencesForTests()
  assert.deepEqual(writeOriginDisplayPreference('', { zoom: 2 }), { zoom: 1, mobileUa: false })
  assert.deepEqual(writeOriginDisplayPreference('file:///tmp/a', { zoom: 2 }), { zoom: 1, mobileUa: false })
  values.set(STORAGE_KEY, 'not json')
  assert.deepEqual(originDisplayPreference('https://example.com/'), { zoom: 1, mobileUa: false })
})

test('hydrate reads host values, migrates local-only origins and notifies subscribers', async () => {
  const values = storageMock()
  resetDisplayPreferencesForTests()
  const previousFetch = globalThis.fetch
  try {
    // Existing localStorage data from before the host store existed.
    values.set(STORAGE_KEY, JSON.stringify({
      'https://local-only.example': { zoom: 1.5, mobileUa: true },
      'https://both.example': { zoom: 1.2, mobileUa: false },
    }))
    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body === undefined ? undefined : JSON.parse(init.body) })
      const body = (init.method ?? 'GET') === 'GET'
        ? { ok: true, preferences: { 'https://both.example': { zoom: 2.5, mobileUa: false }, 'https://host-only.example': { zoom: 0.8, mobileUa: false } } }
        : { ok: true, preferences: {} }
      return { ok: true, json: async () => body }
    }
    let notified = 0
    const unsubscribe = subscribeDisplayPreferences(() => { notified += 1 })
    await hydrateDisplayPreferences()
    unsubscribe()
    assert.equal(notified, 1)
    assert.equal(calls[0].method, 'GET')
    assert.deepEqual(calls.find(call => call.method === 'PUT').body, {
      preferences: { 'https://local-only.example': { zoom: 1.5, mobileUa: true } },
    })
    assert.deepEqual(originDisplayPreference('https://host-only.example/page'), { zoom: 0.8, mobileUa: false })
    assert.deepEqual(originDisplayPreference('https://both.example/'), { zoom: 2.5, mobileUa: false })
    assert.deepEqual(originDisplayPreference('https://local-only.example/'), { zoom: 1.5, mobileUa: true })
    const mirror = JSON.parse(values.get(STORAGE_KEY))
    assert.deepEqual(mirror['https://host-only.example'], { zoom: 0.8, mobileUa: false })
  } finally {
    globalThis.fetch = previousFetch
    resetDisplayPreferencesForTests()
  }
})

test('a write issued before hydration wins over the fetched snapshot', async () => {
  const values = storageMock()
  resetDisplayPreferencesForTests()
  const previousFetch = globalThis.fetch
  try {
    globalThis.fetch = undefined
    writeOriginDisplayPreference('https://race.example/', { zoom: 1.5 })
    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body === undefined ? undefined : JSON.parse(init.body) })
      const body = (init.method ?? 'GET') === 'GET'
        ? { ok: true, preferences: { 'https://race.example': { zoom: 2, mobileUa: false } } }
        : { ok: true, preferences: {} }
      return { ok: true, json: async () => body }
    }
    await hydrateDisplayPreferences()
    assert.deepEqual(originDisplayPreference('https://race.example/'), { zoom: 1.5, mobileUa: false })
    assert.ok(calls.some(call => call.method === 'PUT' && call.body?.origin === 'https://race.example'))
  } finally {
    globalThis.fetch = previousFetch
    resetDisplayPreferencesForTests()
  }
})
