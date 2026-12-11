import { test } from 'node:test'
import assert from 'node:assert/strict'

import { PreferredBrowserViewHost } from '../lib/browser-electron/preferred-browser.js'
import { tabWireId } from '../lib/browser/handles.js'

test('the preferred host forwards presentation to the selected fallback carrier', async t => {
  const shown = []
  const presented = []
  const fallback = {
    createView(id) {
      return {
        id,
        supportsCdpJpeg: true,
        async sendCommand() { return {} },
      }
    },
    destroyView() {},
    showView(handle, label, options) { shown.push([handle.id, label, options]) },
    async presentView(handle, label, options) { presented.push([handle.id, label, options]) },
  }
  const host = new PreferredBrowserViewHost('edge', fallback, undefined, 1)
  t.after(() => host.dispose())
  const id = tabWireId({ owner: 'task', session: 'main', tab: 'one' })
  const view = host.createView(id)
  await view.sendCommand('Runtime.evaluate', { expression: '1' })

  const options = { quiet: true, select: true, user: true }
  host.showView(view, 'task', options)
  await host.presentView(view, 'task', options)
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.deepEqual(shown, [[id, 'task', options]])
  assert.deepEqual(presented, [[id, 'task', options]])
})

test('the preferred host forwards network history to the selected fallback carrier', async t => {
  const fallback = {
    createView(id) {
      return {
        id,
        supportsCdpJpeg: true,
        async sendCommand() { return {} },
        async getNetworkHistory(options) { return options?.reset === true ? [] : [{ requestId: 'r', navigationSeq: 1, timestamp: 1, method: 'GET', url: 'https://example.test/', resourceType: 'Document' }] },
      }
    },
    destroyView() {},
  }
  const host = new PreferredBrowserViewHost('edge', fallback, undefined, 1)
  t.after(() => host.dispose())
  const view = host.createView(tabWireId({ owner: 'task', session: 'main', tab: 'network' }))
  await view.sendCommand('Runtime.evaluate', { expression: '1' })
  const entries = await view.getNetworkHistory()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].requestId, 'r')
})
