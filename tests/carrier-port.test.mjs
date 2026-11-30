import assert from 'node:assert/strict'
import test from 'node:test'
import { ElectronBrowserProvider, ELECTRON_CARRIER_CAPABILITIES } from '../lib/browser-electron/provider.js'
import { testTab } from './canonical-fixtures.mjs'

test('Electron provider self-reports CDP automation capabilities without implying host-specific support', () => {
  const provider = new ElectronBrowserProvider({
    createView: identity => ({ id: identity ?? testTab('carrier-port', 'view'), sendCommand: async () => ({}) }),
    destroyView() {},
  })
  assert.equal(provider.capabilities.carrier.cdp, true)
  assert.ok(provider.capabilities.features.includes('browser.interaction'))
  assert.ok(provider.capabilities.features.includes('browser.execute'))
  assert.ok(provider.capabilities.limitations.includes('host-patch-not-implied'))
  assert.ok(provider.capabilities.limitations.includes('operator-policy-gates-not-implied'))
  assert.ok(provider.capabilities.limitations.includes('download-handle-not-implied'))
  assert.equal(provider.capabilities.features.includes('browser.download'), false)
  assert.equal(provider.capabilities.features.includes('maintenance.patch'), false)
  provider.dispose()
})
