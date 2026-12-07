import { test } from 'node:test'
import assert from 'node:assert/strict'

import { registerCompatibilityHostProbes } from '../lib/compat/host-probes.js'
import { compatibilityHashReader, notifyCompatibilityFactsChanged } from '../lib/compat/tool-runtime.js'

test('compatibility hash reader refreshes after facts change and unsubscribes on dispose', () => {
  let chromeDetected = false
  const disposeProbes = registerCompatibilityHostProbes({
    detectShell: () => ({ kind: 'official-supported', patchable: true, reason: 'fixture host' }),
    readSidebarCompanion: () => ({ status: 'unavailable', methods: [], detail: 'fixture endpoint absent' }),
    detectBrowser: kind => kind === 'chrome' && chromeDetected ? { path: '/fixture/chrome' } : undefined,
    hasElectronRuntime: () => false,
    probeElectronAutomation: () => false,
  })
  const reader = compatibilityHashReader()
  try {
    const initial = reader.read()
    chromeDetected = true
    notifyCompatibilityFactsChanged()
    const refreshed = reader.read()
    assert.notEqual(refreshed, initial)

    reader.dispose()
    chromeDetected = false
    notifyCompatibilityFactsChanged()
    assert.equal(reader.read(), refreshed)
  } finally {
    reader.dispose()
    disposeProbes()
  }
})
