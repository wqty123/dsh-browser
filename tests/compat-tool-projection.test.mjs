import assert from 'node:assert/strict'
import test from 'node:test'
import { projectTool, projectTools, projectionFeaturesForTool } from '../lib/compat/tool-projection.js'

const decision = (feature, status, reasonCode = `${feature}-${status}`) => ({
  schema: 'dsh-browser.compat/v1', feature, status, reasonCode,
  messageKey: 'test', evidence: [], policyRevision: 'sha256:test',
})

test('tool projection keeps open visible through the manual panel alternative', () => {
  const features = projectionFeaturesForTool('dsh_browser_open')
  assert.deepEqual(features.map(feature => feature.id), ['browser.navigate'])
  const projected = projectTool('dsh_browser_open', [
    decision('browser.navigate', 'unavailable'),
    decision('panel.navigate', 'available'),
    decision('panel.open', 'available'),
  ])
  assert.equal(projected.visible, true)
  assert.equal(projected.status, 'degraded')
  assert.ok(projected.reasonCodes.includes('manual-panel-fallback'))
})

test('manual reference list/reveal stay visible when CDP capture is unavailable', () => {
  const projected = projectTool('dsh_browser_reference_list', [decision('reference.manual', 'available'), decision('reference.capture', 'unavailable')])
  assert.equal(projected.visible, true)
  const capture = projectTool('dsh_browser_reference_capture', [decision('reference.manual', 'available'), decision('reference.capture', 'unavailable')])
  assert.equal(capture.visible, false)
})

test('unknown stays visible but marked unknown, degraded stays visible with diagnostics, and reasons are stable', () => {
  const unknown = projectTool('dsh_browser_snapshot', [decision('browser.observe', 'unknown')])
  assert.equal(unknown.visible, true)
  assert.equal(unknown.status, 'unknown')
  const degraded = projectTool('dsh_browser_snapshot', [decision('browser.observe', 'degraded')])
  assert.equal(degraded.visible, true)
  assert.equal(degraded.status, 'degraded')
})

test('unmapped guidance tools stay visible and projection covers requested names exactly', () => {
  assert.equal(projectTool('unmapped-tool', []).visible, true)
  const map = projectTools(['dsh_browser_execute', 'dsh_browser_help'], [decision('browser.execute', 'unavailable'), decision('browser.guidance', 'available')])
  assert.deepEqual([...map.keys()], ['dsh_browser_execute', 'dsh_browser_help'])
  assert.equal(map.get('dsh_browser_execute').visible, false)
  assert.equal(map.get('dsh_browser_help').visible, true)
})

test('the execution engine is projected as browser automation, not as a page-script gate', () => {
  const projected = projectTool('dsh_browser_code', [decision('browser.executionEngine', 'unavailable')])
  assert.equal(projected.visible, false)
  assert.deepEqual(projected.features, ['browser.executionEngine'])
  assert.equal(projectTool('dsh_browser_code', [decision('browser.execute', 'unavailable'), decision('browser.executionEngine', 'available')]).visible, true)
})

test('operation-shaped auth and batch tools are not hidden by one of their optional operations', () => {
  assert.deepEqual(projectionFeaturesForTool('dsh_browser_auth'), [])
  assert.deepEqual(projectionFeaturesForTool('dsh_browser_do'), [])
  assert.equal(projectTool('dsh_browser_auth', [decision('browser.auth', 'unavailable')]).visible, true)
  assert.equal(projectTool('dsh_browser_do', [decision('browser.execute', 'unavailable')]).visible, true)
})

test('challenge detection follows CDP observation while manual takeover remains available', () => {
  const decisions = [
    decision('browser.observe', 'unavailable'),
    decision('browser.takeover', 'available'),
  ]
  assert.equal(projectTool('dsh_browser_challenge', decisions).visible, false)
  assert.equal(projectTool('dsh_browser_request_takeover', decisions).visible, true)
})
