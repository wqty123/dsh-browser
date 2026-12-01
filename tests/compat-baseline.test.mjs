import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CORE_TOOLS, TOOL_GROUPS } from '../src/tool-browser/index.ts'
import { COMPAT_FIXTURES, buildCompatFixture } from './fixtures/compat/fixtures.mjs'
import { projectTools } from '../lib/compat/tool-projection.js'
import { settingsFactsFromRaw } from '../lib/compat/settings-facts.js'
import { browserErrorTaxonomy } from '../lib/tool-browser/errors.js'

const baseline = JSON.parse(readFileSync(new URL('./fixtures/tool-surface-baseline.json', import.meta.url), 'utf8'))
const behavior = JSON.parse(readFileSync(new URL('./fixtures/compat-behavior-baseline.json', import.meta.url), 'utf8'))
const sort = values => [...values].sort()

test('current tool surface remains an explicit baseline for compatibility refactors', () => {
  assert.deepEqual(sort(CORE_TOOLS), baseline.core)
  assert.deepEqual(Object.fromEntries(Object.entries(TOOL_GROUPS).map(([name, tools]) => [name, sort(tools)])), baseline.groups)
})


test('compatibility projection behavior remains an explicit shadow-mode baseline', () => {
  for (const [fixtureName, expected] of Object.entries(behavior.projection)) {
    const entry = COMPAT_FIXTURES.find(candidate => candidate.name === fixtureName)
    assert.ok(entry, `${fixtureName} exists in the deterministic compatibility matrix`)
    const { decisions } = buildCompatFixture(entry)
    const names = Object.keys(expected)
    const projected = projectTools(names, decisions)
    const actual = Object.fromEntries(names.map(name => {
      const projection = projected.get(name)
      return [name, { visible: projection.visible, status: projection.status, reasonCodes: projection.reasonCodes }]
    }))
    assert.deepEqual(actual, expected, fixtureName)
  }
})

test('settings gate behavior is frozen for defaults, malformed input, and explicit off switches', () => {
  const inputs = {
    defaults: {},
    actionsUnreadable: { actions: 'not-an-object' },
    allOff: { actions: { allowExecute: false, allowDownload: false, allowCredentialWrite: false }, credentials: { allowRead: false } },
  }
  for (const [name, expected] of Object.entries(behavior.settingsGates)) {
    assert.deepEqual(settingsFactsFromRaw(inputs[name], '2026-01-01T00:00:00.000Z').gates, expected, name)
  }
})

test('browser error taxonomy metadata remains stable', () => {
  for (const [code, expected] of Object.entries(behavior.errorTaxonomy)) {
    const entry = browserErrorTaxonomy(code)
    assert.ok(entry, code)
    assert.equal(entry.reasonCode, expected.reasonCode, code)
    assert.equal(entry.userAction, expected.userAction, code)
  }
})

test('allowed behavior changes are explicit review rules, not implicit drift', () => {
  assert.ok(Array.isArray(behavior.allowedChanges))
  assert.ok(behavior.allowedChanges.length >= 3)
  assert.ok(behavior.allowedChanges.every(rule => typeof rule === 'string' && rule.length > 20))
})
