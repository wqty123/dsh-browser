import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { collectCompatibilityFacts } from '../lib/compat/collect-facts.js'
import { settingsFactsFromRaw } from '../lib/compat/settings-facts.js'
import { COMPAT_SCHEMA } from '../lib/compat/contracts.js'
import { compatUserAction, compatUserActions } from '../lib/compat/user-actions.js'
import { createCompatReport, handleCompatReport } from '../lib/browser-electron/compat-route.js'

const bridgeScope = {
  dshDesktop: {
    protocolVersion: 1,
    browser: {
      acquire() {}, release() {}, onOpenRequested() {},
      nativeViews: { protocolVersion: 1, persistentSession: true, acquire() {}, release() {} },
      childTabs: { protocolVersion: 2, registerOwner() {}, onCreated() {}, onClosed() {}, adopt() {} },
    },
  },
}

function facts() {
  return collectCompatibilityFacts({
    at: '2026-01-01T00:00:00.000Z',
    shell: { kind: 'official-supported', root: '/tmp/private-host-root', version: '1.0.0', runtime: 'electron', patchable: true },
    scope: bridgeScope,
    settings: settingsFactsFromRaw({}, '2026-01-01T00:00:00.000Z'),
    system: { chrome: { detected: true, cdp: true }, edge: { detected: false }, electron: { detected: true, cdp: false } },
    webPanelPresent: false,
  })
}

function response() {
  const recorded = { status: 0, headers: {}, body: undefined }
  return {
    recorded,
    writeHead(status, headers) { recorded.status = status; recorded.headers = headers ?? {} },
    end(body) { recorded.body = body },
  }
}
const json = res => JSON.parse(String(res.recorded.body))

test('compat report route returns a redacted machine-readable report without writes', async () => {
  const res = response()
  await handleCompatReport({ method: 'GET', headers: { host: 'localhost:3000' } }, res, { collect: () => facts(), pluginVersion: 'test' })
  assert.equal(res.recorded.status, 200)
  const body = json(res)
  assert.equal(body.ok, true)
  assert.equal(body.report.schema, COMPAT_SCHEMA)
  assert.equal(body.report.pluginVersion, 'test')
  assert.equal(body.report.decisions.some(decision => decision.feature === 'browser.navigate'), true)
  assert.deepEqual(body.report.toolRegistration, { mode: 'startup-static', refresh: 'restart-host-or-reload-plugin' })
  assert.equal(JSON.stringify(body.report).includes('/tmp/private-host-root'), false)
})

test('compat report route refuses writes and cross-site reads without collecting facts', async () => {
  for (const request of [
    { method: 'POST', headers: { host: 'localhost:3000' } },
    { method: 'GET', headers: { host: 'localhost:3000', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } },
  ]) {
    let collected = 0
    const res = response()
    await handleCompatReport(request, res, { collect: () => { collected += 1; return facts() } })
    assert.ok([403, 405].includes(res.recorded.status))
    assert.equal(collected, 0)
  }
})


test('report redaction masks absolute executable paths containing spaces', async () => {
  const spaced = facts()
  spaced.carriers.chrome.cdp.evidence.forEach(row => { row.detail = '/opt/company browser/chrome' })
  const report = createCompatReport({ collect: () => spaced })
  assert.equal(JSON.stringify(report).includes('/opt/company browser/chrome'), false)
})

test('user action mapping is stable, structured, and unique', () => {
  assert.equal(compatUserAction('choose-chrome')?.kind, 'carrier')
  assert.equal(compatUserAction('missing') , undefined)
  const report = createCompatReport({ collect: () => facts() })
  const actions = compatUserActions(report.decisions)
  assert.equal(new Set(actions.map(action => action.id)).size, actions.length)
  for (const action of actions) {
    assert.match(action.labelKey, /^compat\.action\./)
    assert.match(action.detailKey, /^compat\.action\./)
  }
})

test('compat-report CLI prints only the JSON report and exits successfully', () => {
  const result = spawnSync(process.execPath, ['scripts/compat-report.mjs'], { encoding: 'utf8', timeout: 20_000 })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  const report = JSON.parse(result.stdout)
  assert.equal(report.schema, COMPAT_SCHEMA)
  assert.equal(Array.isArray(report.decisions), true)
})
