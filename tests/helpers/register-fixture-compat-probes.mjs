// Test composition root: tool-layer tests mount tool-browser without browser-electron, so they
// explicitly compose the same host-probe port the real Electron entry registers. Tests load both
// src/ and lib/ copies in different seams, and each module instance needs the same composition.
import { registerCompatibilityHostProbes as registerLibCompatibilityHostProbes } from '../../lib/compat/host-probes.js'
import { registerCompatibilityHostProbes as registerSrcCompatibilityHostProbes } from '../../src/compat/host-probes.ts'

const probes = {
  detectShell: () => ({ kind: 'official-supported', patchable: true, reason: 'fixture host' }),
  readSidebarCompanion: () => ({ status: 'unavailable', methods: [], detail: 'fixture endpoint absent' }),
}
registerLibCompatibilityHostProbes(probes)
registerSrcCompatibilityHostProbes(probes)
