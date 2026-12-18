import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HANDOFF_CARRIERS, HANDOFF_FRESH_SESSION_NOTE, HANDOFF_SAME_CARRIER_NOTE, handoffEnabled, planHandoff } from '../src/tool-browser/handoff-plan.ts'

const base = { owner: 'session-1', channel: 'sidebar', carrier: 'chrome', reason: 'blocked by captcha', url: 'https://example.test/login' }

test('planHandoff: a different channel triggers a switch and keeps the target carrier', () => {
  const plan = planHandoff(base)
  assert.equal(plan.carrier, 'chrome')
  assert.equal(plan.url, 'https://example.test/login')
  assert.equal(plan.handedOff, true)
  assert.equal(plan.previousChannel, 'sidebar')
})

test('planHandoff: same channel is a no-op switch', () => {
  assert.equal(planHandoff({ ...base, channel: 'edge', carrier: 'edge' }).handedOff, false)
})

test('planHandoff: falls back to the last URL opened by the same task only', () => {
  const plan = planHandoff({ ...base, url: undefined, last: { owner: 'session-1', url: 'https://example.test/challenge' } })
  assert.equal(plan.url, 'https://example.test/challenge')
  assert.throws(() => planHandoff({ ...base, url: undefined, last: { owner: 'other-task', url: 'https://example.test/x' } }), /pass the url/)
  assert.throws(() => planHandoff({ ...base, url: undefined }), /pass the url/)
})

test('planHandoff: refuses bad carriers, empty reasons and non-http urls', () => {
  assert.throws(() => planHandoff({ ...base, carrier: 'sidebar' }), /carrier must be one of/)
  assert.throws(() => planHandoff({ ...base, reason: '   ' }), /reason must not be empty/)
  assert.throws(() => planHandoff({ ...base, reason: 'x'.repeat(1001) }), /too long/)
  assert.throws(() => planHandoff({ ...base, url: 'javascript:alert(1)' }), /only http/)
  assert.throws(() => planHandoff({ ...base, url: 'not a url' }), /invalid url/)
  assert.deepEqual([...HANDOFF_CARRIERS], ['chrome', 'edge', 'electron'])
})

test('handoffEnabled: only an explicit true opts in (#503 review)', () => {
  assert.equal(handoffEnabled(true), true)
  for (const value of [false, undefined, null, 'true', 1, {}, [], 'yes']) assert.equal(handoffEnabled(value), false)
})

test('handoff notes disclose the cross-carrier fresh-session boundary', () => {
  assert.match(HANDOFF_FRESH_SESSION_NOTE, /fresh session/)
  assert.match(HANDOFF_FRESH_SESSION_NOTE, /cookies/)
  assert.match(HANDOFF_FRESH_SESSION_NOTE, /form state/)
  assert.match(HANDOFF_SAME_CARRIER_NOTE, /no switch happened/)
})
