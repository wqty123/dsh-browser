import { test } from 'node:test'
import assert from 'node:assert/strict'

import { escalateHumanChallenge } from '../lib/tool-browser/challenge-escalation.js'
import { createState } from '../lib/tool-browser/state.js'
import { registerCarrierTakeover } from '../lib/browser/takeover-target.js'

test('a background page escalates only a human-takeover challenge to its visible target', async () => {
  const browser = {}
  let revealed = 0
  const unregister = registerCarrierTakeover(browser, owner => [{
    session: 'session:test', owner, tabId: 'tab', pageId: 'page', url: 'https://example.test/',
    connected: () => true,
    reveal: async () => { revealed += 1; return true },
  }])
  try {
    const state = createState()
    state.presentationByTask.set('default', 'background')
    const challenge = { blocked: true, recovery: 'takeover', kind: 'recaptcha' }
    await escalateHumanChallenge(browser, state, 'default', challenge)
    assert.equal(revealed, 1)

    await escalateHumanChallenge(browser, state, 'default', { blocked: true, recovery: 'wait' })
    assert.equal(revealed, 1, 'self-clearing interstitials are not human escalation')

    state.presentationByTask.set('default', 'visible')
    await escalateHumanChallenge(browser, state, 'default', challenge)
    assert.equal(revealed, 1, 'an already visible page needs no escalation')
  } finally {
    unregister()
  }
})
