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


test('a hidden panel challenge escalates through the session that owns it', async () => {
  const calls = []
  const browser = {
    listTabs: async session => {
      calls.push(['listTabs', session])
      return [{ id: 'tab-1', url: 'https://example.test/', active: true }]
    },
    switchTab: async (session, tab, options) => { calls.push(['switchTab', session, tab, options]) },
  }
  const state = createState()
  state.presentationByTask.set('default', 'background')
  state.authority.remember({ open: async () => 'browser:panel', exists: () => true, close: async () => {} }, 'default', undefined, 'browser:panel')

  await escalateHumanChallenge(browser, state, 'default', { blocked: true, recovery: 'takeover', kind: 'recaptcha' })

  assert.deepEqual(calls, [
    ['listTabs', 'browser:panel'],
    ['switchTab', 'browser:panel', 'tab-1', { user: true }],
  ])
})
