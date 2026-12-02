import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { makeHost } from './helpers/provider-host.mjs'
import { DEFAULT_SETTINGS } from '../lib/browser-electron/settings-store.js'
import { executionAuthorityForSettings } from '../lib/compat/execution-authority.js'

test('repeated session open/close cycles release views and provider session state', async () => {
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host, {
    history: { enabled: false },
    execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS),
  })
  for (let cycle = 0; cycle < 100; cycle += 1) {
    const session = await provider.open(`soak-${cycle}`)
    await provider.close(session)
    assert.equal(provider.sessions.has(session), false)
  }
  assert.equal(provider.sessions.size, 0)
  assert.equal(host.views.size, 0)
  provider.dispose()
})

test('operation history remains bounded during a long-lived session', async () => {
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host, {
    history: { enabled: false },
    execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS),
  })
  const session = await provider.open('soak-history')
  for (let index = 0; index < 520; index += 1) {
    await provider.openUrl(session, { url: `https://soak.example/${index}`, newTab: false })
  }
  const history = await provider.history(session)
  assert.equal(history.length <= 500, true)
  assert.equal(host.views.size <= 1, true, 'replacing the active tab does not accumulate views')
  await provider.close(session)
  assert.equal(provider.sessions.size, 0)
  assert.equal(host.views.size, 0)
  provider.dispose()
})
