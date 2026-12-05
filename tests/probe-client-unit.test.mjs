import test from 'node:test'
import assert from 'node:assert/strict'
import { effectText, observedEffect, pageFingerprint, poll, probeLive } from '../lib/tool-browser/probe-client.js'

test('pageFingerprint and observedEffect expose checked, unchanged and uncertain branches', async () => {
  const browser = {
    calls: 0,
    execute: async () => {
      browser.calls += 1
      return { ok: true, value: browser.calls === 1 ? '"before"' : '"after"' }
    },
  }
  assert.equal(await pageFingerprint(browser, 's'), '"before"')
  assert.equal((await observedEffect(browser, 's', '"before"')).verified, true)
  assert.equal((await observedEffect({ execute: async () => ({ ok: false }) }, 's', '"before"')).note, 'The effect could not be checked.')
  assert.equal(await pageFingerprint({ execute: async () => { throw new Error('gone') } }, 's'), undefined)
  assert.match(effectText({ verified: true }), /Visible change observed/)
  assert.match(effectText({}), /effect could not be checked/)
})

test('probeLive reinstalls once after navigation and rethrows unrelated failures', async () => {
  let calls = 0
  let installs = 0
  const browser = {
    pageOperation: async (_s, request) => {
      if (request.operation === 'install') {
        installs += 1
        return { ok: true, value: 'true' }
      }
      calls += 1
      if (calls === 1) return { ok: false, exception: 'probe-not-installed' }
      return { ok: true, value: '{"ok":true}' }
    },
  }
  assert.deepEqual(await probeLive(browser, 's', 'summary'), { ok: true })
  assert.equal(installs, 1)
  await assert.rejects(probeLive({ pageOperation: async () => ({ ok: false, exception: 'other' }) }, 's', 'summary'), /other/)
})

test('poll returns immediate, retry and exhausted outcomes', async () => {
  assert.equal(await poll(async () => 'now', 10, 1), 'now')
  let calls = 0
  assert.equal(await poll(async () => ++calls === 2 ? 'later' : undefined, 30, 1), 'later')
  assert.equal(await poll(async () => undefined, 1, 5), undefined)
})
