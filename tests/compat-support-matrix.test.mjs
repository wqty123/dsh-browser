import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const doc = readFileSync(new URL('../docs/compatibility-matrix.md', import.meta.url), 'utf8')
const baseline = JSON.parse(readFileSync(new URL('./fixtures/compat/official-supported.full.json', import.meta.url), 'utf8'))
const variants = JSON.parse(readFileSync(new URL('./fixtures/compat/variants.json', import.meta.url), 'utf8'))
const baselineMatrix = Object.fromEntries(baseline.decisions.map(row => [row.feature, `${row.status}:${row.reasonCode}`]))
const matrix = {
  [variants.baseline]: baselineMatrix,
  ...Object.fromEntries(Object.entries(variants.fixtures).map(([name, variant]) => [
    name,
    { ...baselineMatrix, ...variant.decisionChanges },
  ])),
}
const supportedSection = doc.split('## Supported combinations')[1]?.split('## Supported with explicit degradation')[0] ?? ''
const degradedSection = doc.split('## Supported with explicit degradation or manual-only boundaries')[1]?.split('## Unsupported as supported commitments')[0] ?? ''
const names = text => [...text.matchAll(/`([^`]+)`/g)].map(match => match[1]).filter(name => matrix[name] !== undefined)

test('every supported matrix commitment is backed by a deterministic fixture', () => {
  const supported = names(supportedSection)
  assert.deepEqual(supported, [
    'official-supported.full',
    'tauri.full',
    'official-supported.url-only-child-tabs',
    'official-supported.unpatchable',
    'third-party-shell.bridge-present',
  ])
  for (const name of supported) {
    assert.equal(matrix[name]['plugin.load']?.startsWith('available:'), true, `${name} plugin.load`)
    assert.equal(matrix[name]['settings.read']?.startsWith('available:'), true, `${name} settings.read`)
    assert.equal(matrix[name]['browser.observe']?.startsWith('available:'), true, `${name} browser.observe`)
    assert.notEqual(matrix[name]['browser.observe']?.startsWith('unknown:'), true, `${name} must not call unknown support`)
  }
})

test('manual/degraded commitments are backed by fixtures and keep their documented boundaries', () => {
  const degraded = names(degradedSection)
  assert.deepEqual(degraded, [
    'official-supported.no-child-tabs',
    'official-supported.legacy-bridge',
    'web.panel',
    'no-host.standard',
  ])
  assert.equal(matrix['web.panel']['sidebar.acquire'].startsWith('unavailable:'), true)
  assert.equal(matrix['web.panel']['panel.navigate'].startsWith('available:'), true)
  assert.equal(matrix['official-supported.no-child-tabs']['sidebar.childTabs'].startsWith('unavailable:'), true)
  assert.equal(matrix['no-host.standard']['panel.open'].startsWith('unavailable:'), true)
})

test('unsupported fixture modes remain absent from supported sections', () => {
  const claimed = new Set([...names(supportedSection), ...names(degradedSection)])
  for (const name of ['official-supported.bridge-absent', 'tauri.bridge-absent', 'third-party-shell.bridge-absent', 'web.no-system-browser', 'no-host.unprobed', 'gates.all-off']) {
    assert.equal(claimed.has(name), false, `${name} is a degradation/failure mode, not a support commitment`)
  }
})
