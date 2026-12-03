/**
 * Compatibility contract matrix: deterministic host/protocol/settings fixtures compiled into
 * CompatReport snapshots under tests/fixtures/compat/. Regenerate intentionally with
 * `UPDATE_COMPAT_SNAPSHOTS=1 node tests/run.mjs tests/compat-matrix.test.mjs` and review the diff.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BROWSER_FEATURES } from '../lib/compat/feature-catalog.js'
import { COMPAT_FIXTURES, FACTS_AT, POLICY_AT, PRIVATE_ROOT, REPORT_AT, buildCompatFixture, snapshotText, variantEvidence } from './fixtures/compat/fixtures.mjs'

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'compat')
const update = process.env.UPDATE_COMPAT_SNAPSHOTS === '1'
const built = COMPAT_FIXTURES.map(entry => ({ name: entry.name, entry, ...buildCompatFixture(entry) }))
const byName = new Map(built.map(row => [row.name, row]))
const decision = (name, feature) => byName.get(name).report.decisions.find(row => row.feature === feature)

function assertSnapshot(file, value) {
  const path = join(dir, file)
  const text = snapshotText(value)
  if (update || !existsSync(path)) {
    assert.ok(update, `missing snapshot ${file}; run with UPDATE_COMPAT_SNAPSHOTS=1`)
    writeFileSync(path, text)
    return
  }
  assert.equal(text, readFileSync(path, 'utf8'), `${file} drifted; rerun with UPDATE_COMPAT_SNAPSHOTS=1 and review the diff`)
}

test('baseline compat report snapshot', () => {
  assertSnapshot('official-supported.full.json', byName.get('official-supported.full').report)
})

test('variant compat evidence is compressed against the baseline', () => {
  assertSnapshot('variants.json', variantEvidence(built))
})

test('every snapshot on disk belongs to a fixture', () => {
  const expected = new Set(['official-supported.full.json', 'variants.json'])
  const stale = readdirSync(dir).filter(file => file.endsWith('.json') && !expected.has(file))
  assert.deepEqual(stale, [])
})

test('compressed variant changes are meaningful keys against the baseline', () => {
  const evidence = variantEvidence(built)
  const baseline = byName.get(evidence.baseline).report
  const baselineDecisions = new Map(baseline.decisions.map(row => [row.feature, `${row.status}:${row.reasonCode}`]))
  const baselineCarriers = new Map()
  for (const [carrier, capabilities] of Object.entries(baseline.inventory.carriers)) {
    for (const [capability, value] of Object.entries(capabilities)) baselineCarriers.set(`${carrier}.${capability}`, value.status)
  }
  for (const [name, variant] of Object.entries(evidence.fixtures)) {
    const report = byName.get(name).report
    assert.deepEqual(variant.summary, report.summary, name)
    for (const [feature, value] of Object.entries(variant.decisionChanges)) {
      assert.ok(baselineDecisions.has(feature), `${name}: unknown decision ${feature}`)
      assert.notEqual(baselineDecisions.get(feature), value, `${name}: non-change ${feature}`)
    }
    for (const [capability, value] of Object.entries(variant.carrierStatusChanges)) {
      assert.ok(baselineCarriers.has(capability), `${name}: unknown carrier capability ${capability}`)
      assert.notEqual(baselineCarriers.get(capability), value, `${name}: non-change ${capability}`)
    }
  }
})

test('fixture reports are deterministic and carry only fixed timestamps', () => {
  for (const row of built) {
    assert.equal(snapshotText(buildCompatFixture(row.entry).report), snapshotText(row.report), row.name)
    assert.equal(row.report.generatedAt, REPORT_AT)
    assert.equal(row.report.inventory.generatedAt, FACTS_AT)
    assert.equal(row.report.policy.createdAt, POLICY_AT)
    const stamps = JSON.stringify(row.report).match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu) ?? []
    assert.deepEqual([...new Set(stamps)].filter(at => ![FACTS_AT, POLICY_AT, REPORT_AT].includes(at)), [], row.name)
    assert.equal(row.report.host.os, 'linux')
    assert.equal(row.report.host.arch, 'x64')
  }
})

test('fixture reports cover the catalog once and redact the host root', () => {
  for (const row of built) {
    assert.deepEqual(row.report.decisions.map(entry => entry.feature), BROWSER_FEATURES.map(entry => entry.id), row.name)
    assert.doesNotMatch(JSON.stringify(row.report), new RegExp(PRIVATE_ROOT.replaceAll('/', '\\/'), 'u'), row.name)
    const { summary } = row.report
    assert.equal(summary.available + summary.degraded + summary.unavailable + summary.unknown, BROWSER_FEATURES.length, row.name)
  }
})

test('host kinds map to their patch contract', () => {
  const kinds = {
    'official-supported.full': ['official-supported', true, 'host-official-supported'],
    'official-supported.unpatchable': ['official-supported', false, 'host-official-unpatchable'],
    'tauri.full': ['tauri', true, 'host-tauri-patchable'],
    'third-party-shell.bridge-present': ['third-party-shell', false, 'host-third-party-readonly'],
    'web.panel': ['web', false, 'host-web-patch-not-probed'],
    'no-host.standard': ['none', false, 'host-absent'],
  }
  for (const [name, [kind, allowed, reasonCode]] of Object.entries(kinds)) {
    const { host } = byName.get(name).report
    assert.equal(host.kind, kind, name)
    assert.equal(host.patch.allowed, allowed, name)
    assert.equal(host.patch.reasonCode, reasonCode, name)
    assert.equal(decision(name, 'maintenance.patch').status, allowed ? 'available' : 'unavailable', name)
  }
})

test('bridge, nativeViews and childTabs variants drive the sidebar decisions', () => {
  const expect = {
    'official-supported.full': ['available', 'available', 'available'],
    'official-supported.url-only-child-tabs': ['available', 'available', 'degraded'],
    'official-supported.no-child-tabs': ['available', 'available', 'unavailable'],
    'official-supported.legacy-bridge': ['available', 'unavailable', 'unavailable'],
    'official-supported.bridge-absent': ['unknown', 'unknown', 'unknown'],
    'tauri.bridge-absent': ['unknown', 'unknown', 'unknown'],
    'third-party-shell.bridge-absent': ['unavailable', 'unavailable', 'unavailable'],
    'web.panel': ['unavailable', 'unavailable', 'unavailable'],
  }
  for (const [name, statuses] of Object.entries(expect)) {
    assert.deepEqual(['sidebar.acquire', 'sidebar.nativeViews', 'sidebar.childTabs'].map(feature => decision(name, feature).status), statuses, name)
  }
  assert.equal(decision('official-supported.url-only-child-tabs', 'sidebar.childTabs').reasonCode, 'native-child-unavailable')
  assert.equal(decision('official-supported.url-only-child-tabs', 'sidebar.childTabs').userAction, undefined)
  assert.equal(decision('official-supported.legacy-bridge', 'sidebar.nativeViews').reasonCode, 'native-surface-unavailable')
  assert.deepEqual(byName.get('official-supported.url-only-child-tabs').report.inventory.protocols.childTabs?.modes, ['url-only'])
  assert.deepEqual(byName.get('official-supported.full').report.inventory.protocols.childTabs?.modes, ['native-opener'])
  assert.equal(byName.get('official-supported.bridge-absent').report.inventory.protocols.browserBridge, undefined)
})

test('web and no-host fixtures fall back explicitly instead of guessing', () => {
  assert.equal(decision('web.panel', 'panel.open').status, 'available')
  assert.equal(decision('web.no-system-browser', 'browser.navigate').status, 'unavailable')
  assert.deepEqual(decision('web.no-system-browser', 'browser.navigate').fallback, { feature: 'panel.navigate', carrier: 'webPanel', automatic: false })
  assert.equal(decision('no-host.standard', 'panel.open').reasonCode, 'panel-unavailable')
  assert.equal(decision('no-host.standard', 'browser.navigate').status, 'available')
  assert.equal(decision('no-host.unprobed', 'browser.navigate').status, 'unknown')
})

test('settings gate matrix closes exactly the gated features', () => {
  const base = byName.get('official-supported.full').report
  const gates = {
    'gates.execute-off': { 'browser.execute': 'execute-gate-off' },
    'gates.download-off': { 'browser.download': 'download-gate-off' },
    'gates.credential-read-off': { 'browser.auth': 'credential-read-gate-off' },
    'gates.credential-write-off': { 'browser.auth': 'credential-write-gate-off' },
    'gates.all-off': { 'browser.execute': 'execute-gate-off', 'browser.download': 'download-gate-off', 'browser.auth': 'credential-read-gate-off' },
    'gates.actions-unreadable': { 'browser.execute': 'execute-gate-off', 'browser.download': 'download-gate-off', 'browser.auth': 'credential-write-gate-off' },
  }
  for (const [name, closed] of Object.entries(gates)) {
    const { report } = byName.get(name)
    if (name === 'gates.execute-off') assert.equal(report.policy.revision, base.policy.revision, `${name} now matches the fail-closed default`)
    else assert.notEqual(report.policy.revision, base.policy.revision, name)
    for (const [index, row] of report.decisions.entries()) {
      const reasonCode = closed[row.feature]
      if (reasonCode === undefined) {
        assert.deepEqual({ ...row, policyRevision: undefined }, { ...base.decisions[index], policyRevision: undefined }, `${name} ${row.feature}`)
      } else {
        assert.equal(row.status, 'unavailable', `${name} ${row.feature}`)
        assert.equal(row.reasonCode, reasonCode, `${name} ${row.feature}`)
      }
    }
  }
  assert.equal(base.policy.gates.execute, false, 'execute')
  for (const gate of ['download', 'credentialRead', 'credentialWrite']) assert.equal(base.policy.gates[gate], true, gate)
})
