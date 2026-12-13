import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { makeHost } from './helpers/provider-host.mjs'

async function waitFor(fn, ms = 1000) {
  const deadline = Date.now() + ms
  for (;;) {
    if (await fn()) return
    if (Date.now() >= deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('context-menu navigation activates the clicked tab before acting', async () => {
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open('context-menu-target')
  await provider.openUrl(session, { url: 'https://first.example/', newTab: true })
  const tabs = await provider.listTabs(session)
  assert.equal(tabs.length, 2)

  await provider.switchTab(session, tabs[0].id)
  assert.equal((await provider.listTabs(session)).find(tab => tab.active).id, tabs[0].id)

  host.userAction({ type: 'reload', windowId: session, viewId: tabs[1].id })
  await waitFor(async () => (await provider.listTabs(session)).find(tab => tab.active).id === tabs[1].id)
  await waitFor(() => host.events.reload >= 1)
  await provider.close(session)
})
