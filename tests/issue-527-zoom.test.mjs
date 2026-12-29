// #527: the sidebar chrome zoom range is one canonical 50%-300% contract shared by the
// web sidebar, the Electron sidebar view and the standalone Electron window shortcuts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MAX_ZOOM, MIN_ZOOM, ZOOM_STEP, clampZoom, originDisplayPreference, writeOriginDisplayPreference, zoomBy } from '../src/client/browser/display-preferences.ts'
import { zoomFactorAfter } from '../lib/browser-electron/zoom-policy.js'
import { zh, en, ja, es, fr, de, ru, pt } from '../src/client/locales.ts'

function storageMock() {
  const values = new Map()
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)) },
    removeItem: key => { values.delete(key) },
  }
  return values
}

test('the canonical zoom range is 50%-300% in 10-point steps', () => {
  assert.equal(MIN_ZOOM, 0.5)
  assert.equal(MAX_ZOOM, 3)
  assert.equal(ZOOM_STEP, 0.1)
  assert.equal(clampZoom(0.01), 0.5)
  assert.equal(clampZoom(0.49), 0.5)
  assert.equal(clampZoom(1.11), 1.11, 'stored factors round to whole percent')
  assert.equal(clampZoom(1.999), 2)
  assert.equal(clampZoom(2.5), 2.5)
  assert.equal(clampZoom(2.999), 3)
  assert.equal(clampZoom(99), 3, 'the shared-browser 300% ceiling is implemented')
  for (const invalid of [NaN, Infinity, -Infinity, undefined, null, '2']) {
    assert.equal(clampZoom(invalid), 1)
  }
})

test('zoom steps clamp at both ends and stay per exact origin', () => {
  storageMock()
  const url = 'https://example.com/path'
  assert.deepEqual(zoomBy(url, 1), { zoom: 1.1, mobileUa: false })
  for (let i = 0; i < 20; i += 1) zoomBy(url, 1)
  assert.equal(originDisplayPreference(url).zoom, 3, 'zoom-in stops at 300%')
  assert.deepEqual(originDisplayPreference('https://example.com/elsewhere'), { zoom: 3, mobileUa: false }, 'origin memory ignores the path')
  assert.deepEqual(originDisplayPreference('https://other.example/'), { zoom: 1, mobileUa: false }, 'another origin keeps its own factor')
  writeOriginDisplayPreference('https://saved.example/', { zoom: 1.5 })
  for (let i = 0; i < 20; i += 1) zoomBy('https://saved.example/', -1)
  assert.equal(originDisplayPreference('https://saved.example/').zoom, 0.5, 'zoom-out stops at 50%')
  assert.deepEqual(writeOriginDisplayPreference('https://saved.example/', { zoom: 1 }), { zoom: 1, mobileUa: false }, 'reset returns to 100%')
})

test('standalone Electron zoom shortcuts use the same 50%-300% range', () => {
  assert.equal(zoomFactorAfter(1, 'in'), 1.1)
  assert.equal(zoomFactorAfter(1.95, 'in'), 2.05)
  assert.equal(zoomFactorAfter(2.95, 'in'), 3)
  assert.equal(zoomFactorAfter(3, 'in'), 3)
  assert.equal(zoomFactorAfter(0.55, 'out'), 0.5)
  assert.equal(zoomFactorAfter(0.5, 'out'), 0.5)
  assert.equal(zoomFactorAfter(1.7, 'reset'), 1)
})

test('carrier clamps reuse the canonical helper and the menu row stays wired', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  for (const path of ['../src/client/view/IframePresentation.ts', '../src/client/electron/ElectronWebviewPresentation.ts']) {
    const source = read(path)
    assert.match(source, /clampZoom/, `${path} clamps through the shared helper`)
    assert.doesNotMatch(source, /Math\.(?:min|max)\(\s*2,\s*Math\.(?:max|min)\(\s*0\.5/, `${path} must not restate the range`)
  }
  const body = read('../src/client/view/BrowserBody.tsx')
  assert.match(body, /zoomBy\(displayUrl, direction\)/, 'zoom buttons and shortcuts share the origin-memory step helper')
  assert.doesNotMatch(body, /Math\.(?:min|max)\(\s*2,\s*Math\.(?:max|min)\(\s*0\.5/, 'BrowserBody must not restate the range')
  for (const needle of [`role="menu"`, "t('zoom.label')", "t('zoom.out')", "t('zoom.in')", "t('zoom.reset')", 'changeZoom(-1)', 'changeZoom(1)', 'changeZoom(0)', 'chrome.zoom && displayConfigurable']) {
    assert.ok(body.includes(needle), `missing zoom menu wiring: ${needle}`)
  }
  for (const [locale, table] of Object.entries({ zh, en, ja, es, fr, de, ru, pt })) {
    for (const key of ['zoom.label', 'zoom.out', 'zoom.in', 'zoom.reset']) {
      assert.equal(typeof table[key], 'string', `${locale} lacks ${key}`)
      assert.ok(table[key].trim() !== '', `${locale} has an empty ${key}`)
    }
  }
})
