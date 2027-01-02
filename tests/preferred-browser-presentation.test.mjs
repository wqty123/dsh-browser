import { test } from 'node:test'
import assert from 'node:assert/strict'

import { PreferredBrowserViewHost } from '../lib/browser-electron/preferred-browser.js'
import { tabWireId } from '../lib/browser/handles.js'
import { testScope, testTab } from './canonical-fixtures.mjs'

function client() {
  const calls = []
  return {
    calls,
    status: () => ({ connected: true, state: 'connected', browser: 'edge', epoch: 'epoch', detail: 'test' }),
    connect: async () => {},
    onEvent: () => () => {},
    dispose() {},
    request: async operation => {
      calls.push(operation)
      if (operation.kind === 'create') return { lease: operation.view, tabId: 1 }
      return { ok: true }
    },
  }
}

test('the personal-profile host routes commands through the extension with an inactive tab and no focus change', async t => {
  const connection = client()
  const host = new PreferredBrowserViewHost('edge', connection, 10)
  t.after(() => host.dispose())
  const id = tabWireId({ owner: 'task', session: 'main', tab: 'one' })
  const view = host.createView(id)
  await view.sendCommand('Runtime.evaluate', { expression: '1' })
  const options = { quiet: true, select: true, user: true }
  host.showView(view, 'task', options)
  await host.presentView(view, 'task', options)
  assert.equal(host.connectedView(id), true)
  const cdp = connection.calls.find(call => call.kind === 'cdp' && call.method === 'Runtime.evaluate')
  assert.equal(typeof cdp.lease, 'string', 'the command carries the lease returned for this view')
  assert.equal(connection.calls.filter(call => call.kind === 'cdp').length, 1, 'one command is forwarded to the extension')
  assert.equal(connection.calls.some(call => /bringToFront|activateTarget/i.test(String(call.method ?? ''))), false)
})

test('a disconnected personal-profile host fails every operation without starting a separate profile', async t => {
  const connected = false
  const connection = {
    status: () => ({ connected, state: connected ? 'connected' : 'not-connected', browser: 'edge', epoch: 'epoch', detail: 'test' }),
    connect: async () => { if (!connected) throw new Error('not connected') },
    onEvent: () => () => {}, dispose() {},
    request: async () => ({ ok: true }),
  }
  const host = new PreferredBrowserViewHost('edge', connection, 5)
  t.after(() => host.dispose())
  const view = host.createView(testTab('disconnected'))
  await assert.rejects(view.sendCommand('Runtime.evaluate', {}), /personal-profile mode is selected/)
  await assert.rejects(host.listPages(testScope('scope')), /personal-profile mode is selected/)
})
