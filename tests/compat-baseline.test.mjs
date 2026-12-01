import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { CORE_TOOLS, TOOL_GROUPS } from '../src/tool-browser/index.ts'
import { COMPAT_FIXTURES, buildCompatFixture } from './fixtures/compat/fixtures.mjs'
import { projectTools } from '../lib/compat/tool-projection.js'
import { settingsFactsFromRaw } from '../lib/compat/settings-facts.js'
import { browserErrorTaxonomy } from '../lib/tool-browser/errors.js'
import { diagnosticTail } from '../lib/browser-electron/system-browser-detection.js'
import { epochUrl, samePageEpoch } from '../lib/browser/invocation.js'
import { CredentialVault } from '../lib/browser-electron/credential-vault.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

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

test('security redaction and page-epoch behavior remain frozen', () => {
  for (const item of behavior.securityRedaction.diagnosticTail) assert.equal(diagnosticTail(item.input), item.expected)
  for (const item of behavior.securityRedaction.epochUrl) assert.equal(epochUrl(item.input), item.expected)
  for (const item of behavior.securityRedaction.samePageEpoch) assert.equal(samePageEpoch(item.a ?? undefined, item.b ?? undefined), item.expected, item.name)
})

test('credential vault security invariants remain frozen', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-browser-baseline-vault-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const vault = await CredentialVault.open(join(root, 'vault.json'), join(root, 'vault.key'))
  const secret = behavior.credentialVault.plaintextCanaries[0]
  const entry = await vault.add({ origin: 'https://user:pw@EXAMPLE.com:443/login?q=x', username: 'alice', password: secret })
  const stored = readFileSync(join(root, 'vault.json'), 'utf8')
  for (const canary of behavior.credentialVault.plaintextCanaries) assert.equal(stored.includes(canary), false)
  assert.equal(Object.hasOwn(vault.list()[0], 'password'), false)
  for (const item of behavior.credentialVault.originCases) {
    assert.deepEqual(vault.list(item.input).map(candidate => candidate.origin), item.matches)
  }
  await assert.rejects(vault.use(entry.id, 'https://example.com:4443/login'), /origin does not match/u)
  const used = await vault.use(entry.id, 'https://EXAMPLE.com/login')
  assert.equal(used.password, secret)
})

test('allowed behavior changes are explicit review rules, not implicit drift', () => {
  assert.ok(Array.isArray(behavior.allowedChanges))
  assert.ok(behavior.allowedChanges.length >= 3)
  assert.ok(behavior.allowedChanges.every(rule => typeof rule === 'string' && rule.length > 20))
})
