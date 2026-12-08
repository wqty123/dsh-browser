import { test } from 'node:test'
import assert from 'node:assert/strict'

import { registerCompatibilityHostProbes } from '../lib/compat/host-probes.js'
import { compatibilityHashReader, notifyCompatibilityFactsChanged } from '../lib/compat/tool-runtime.js'

const fixtureProbes = (chromeDetected, electronProbes) => ({
  detectShell: () => ({ kind: 'official-supported', patchable: true, reason: 'fixture host' }),
  readSidebarCompanion: () => ({ status: 'unavailable', methods: [], detail: 'fixture endpoint absent' }),
  detectBrowser: kind => kind === 'chrome' && chromeDetected() ? { path: '/fixture/chrome' } : undefined,
  hasElectronRuntime: () => false,
  probeElectronAutomation: () => { electronProbes.count++; return false },
})

test('compatibility hash reader refreshes after facts change and unsubscribes on dispose', () => {
  let chromeDetected = false
  const electronProbes = { count: 0 }
  const disposeProbes = registerCompatibilityHostProbes(fixtureProbes(() => chromeDetected, electronProbes))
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

test('startup readers share one machine probe before the first facts change', () => {
  let chromeDetected = false
  const electronProbes = { count: 0 }
  const disposeProbes = registerCompatibilityHostProbes(fixtureProbes(() => chromeDetected, electronProbes))
  const first = compatibilityHashReader()
  const second = compatibilityHashReader()
  try {
    assert.equal(electronProbes.count, 1, 'two startup readers must not scan the machine twice')
    assert.equal(first.read(), second.read())
  } finally {
    first.dispose()
    second.dispose()
    disposeProbes()
  }
})

test('one facts-change notification shares its machine probe across refreshing runtimes', () => {
  let chromeDetected = false
  const electronProbes = { count: 0 }
  const disposeProbes = registerCompatibilityHostProbes(fixtureProbes(() => chromeDetected, electronProbes))
  const first = compatibilityHashReader()
  const second = compatibilityHashReader()
  try {
    const probesBefore = electronProbes.count
    chromeDetected = true
    notifyCompatibilityFactsChanged()
    assert.equal(electronProbes.count - probesBefore, 1)
    assert.equal(first.read(), second.read())
  } finally {
    first.dispose()
    second.dispose()
    disposeProbes()
  }
})
