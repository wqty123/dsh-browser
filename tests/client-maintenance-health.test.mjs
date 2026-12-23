// Issue #525: host-owned maintenance.patch limitations stay informational, not health issues.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_SETTINGS, mount, renderPanel, textOf } from './helpers/client-panel-harness.mjs'

const fetchFor = report => async url => {
  if (String(url).endsWith('/compat-report')) return { ok: true, status: 200, json: async () => ({ ok: true, report }) }
  return { ok: true, status: 200, json: async () => ({ ok: true, settings: DEFAULT_SETTINGS, path: '/tmp/settings.json' }) }
}

test('compatibility health ignores host-owned maintenance limits across host kinds without hiding them', async () => {
  const hostReasons = [
    'host-absent', 'host-web-unpatchable', 'host-web-patch-not-probed',
    'host-official-unsupported', 'host-official-unpatchable', 'host-third-party-readonly',
  ]
  for (const hostKind of ['web', 'none', 'unsupported']) {
    const maintenance = hostReasons.map(reasonCode => ({
      feature: 'maintenance.patch', status: 'unavailable', reasonCode,
      messageKey: 'compat.error.hostPatchUnavailable', evidence: [],
    }))
    const reportWithoutRealAlert = { host: { kind: hostKind }, decisions: maintenance }
    const reportWithRealAlert = {
      host: { kind: hostKind },
      decisions: [...maintenance, {
        feature: 'browser.download', status: 'unavailable', reasonCode: 'carrier-capability-unavailable',
        messageKey: 'compat.error.carrierCapability', evidence: [],
      }],
    }
    for (const [report, expectedIssues] of [[reportWithoutRealAlert, 0], [reportWithRealAlert, 1]]) {
      const fetchMock = fetchFor(report)
      const mounted = await mount({ fetch: fetchMock, render: false })
      const summaries = []
      const tree = await renderPanel(() => mounted.exports.__compatibilityReport({ onSummary: summary => summaries.push(summary) }), mounted.host, fetchMock)
      assert.equal(summaries.at(-1)?.issues, expectedIssues, `${hostKind}: only real runtime failures count as health issues`)
      const text = textOf(tree).join(' | ')
      assert.match(text, /maintenance\.patch/, 'the maintenance row stays visible in the detailed report')
      for (const reasonCode of hostReasons) assert.ok(text.includes(reasonCode), `${reasonCode} remains visible`)
      if (expectedIssues === 1) assert.match(text, /carrier-capability-unavailable/)
    }
  }
})

test('compatibility health still counts non-host maintenance failures', async () => {
  const report = {
    host: { kind: 'web' },
    decisions: [{
      feature: 'maintenance.patch', status: 'unavailable', reasonCode: 'maintenance-source-invalid',
      messageKey: 'compat.error.hostPatchUnavailable', evidence: [],
    }],
  }
  const fetchMock = fetchFor(report)
  const mounted = await mount({ fetch: fetchMock, render: false })
  const summaries = []
  await renderPanel(() => mounted.exports.__compatibilityReport({ onSummary: summary => summaries.push(summary) }), mounted.host, fetchMock)
  assert.equal(summaries.at(-1)?.issues, 1)
})
