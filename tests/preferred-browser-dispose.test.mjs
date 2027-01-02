import { test } from 'node:test'
import assert from 'node:assert/strict'

import { PreferredBrowserViewHost } from '../lib/browser-electron/preferred-browser.js'
import { testTab } from './canonical-fixtures.mjs'

function client() {
  let disposed = false
  const requests = []
  return {
    get disposed() { return disposed },
    requests,
    status: () => ({ connected: true, state: 'connected', browser: 'edge', epoch: 'epoch', detail: 'test' }),
    connect: async () => {},
    onEvent: () => () => {},
    dispose() { disposed = true },
    request: async operation => {
      requests.push(operation)
      return operation.kind === 'create' ? { lease: operation.view, tabId: 1 } : { ok: true }
    },
  }
}

test('disposing the personal-profile host releases its extension views and refuses later work', async () => {
  const connection = client()
  const host = new PreferredBrowserViewHost('edge', connection, 10)
  const view = host.createView(testTab('presented'))
  await view.sendCommand('Runtime.evaluate', { expression: '1' })
  const disposal = host.dispose()
  assert.equal(host.disposed, true)
  await disposal
  await assert.rejects(view.sendCommand('Runtime.evaluate', {}), /released/)
  for (let attempt = 0; attempt < 50 && !connection.disposed; attempt++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(connection.disposed, true, 'the extension client is released exactly once')
  assert.ok(connection.requests.some(request => request.kind === 'detach'), 'an attached view is detached on disposal')
  assert.equal(connection.requests.some(request => request.kind === 'close'), false, 'disposal never closes the user\'s tabs')
  assert.equal(host.dispose(), disposal, 'disposal is idempotent')
})
