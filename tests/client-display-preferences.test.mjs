import { test } from 'node:test'
import assert from 'node:assert/strict'
import { originDisplayPreference, writeOriginDisplayPreference } from '../src/client/browser/display-preferences.ts'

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
  assert.deepEqual(originDisplayPreference('https://example.com/path'), { zoom: 1, mobileUa: false })
  writeOriginDisplayPreference('https://example.com/path', { zoom: 1.234, mobileUa: true })
  writeOriginDisplayPreference('https://other.example/', { zoom: 0.5 })
  assert.deepEqual(originDisplayPreference('https://example.com/another'), { zoom: 1.23, mobileUa: true })
  assert.deepEqual(originDisplayPreference('https://other.example/'), { zoom: 0.5, mobileUa: false })
  assert.equal(values.size, 1)
  writeOriginDisplayPreference('https://example.com/', { zoom: 99 })
  assert.equal(originDisplayPreference('https://example.com/').zoom, 2)
  writeOriginDisplayPreference('https://example.com/', { zoom: 0 })
  assert.equal(originDisplayPreference('https://example.com/').zoom, 0.5)
})

test('display preferences ignore non-page URLs and corrupt stored data', () => {
  const values = storageMock()
  assert.deepEqual(writeOriginDisplayPreference('', { zoom: 2 }), { zoom: 1, mobileUa: false })
  assert.deepEqual(writeOriginDisplayPreference('file:///tmp/a', { zoom: 2 }), { zoom: 1, mobileUa: false })
  values.set('dsh-builtin-browser.display-preferences.v1', 'not json')
  assert.deepEqual(originDisplayPreference('https://example.com/'), { zoom: 1, mobileUa: false })
})
