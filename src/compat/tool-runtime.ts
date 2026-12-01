import { readFileSync } from 'node:fs'
import { SettingsStore, settingsPath } from '../browser-electron/settings-store.ts'
import { compileCapabilityInventory } from './capability-inventory.ts'
import type { CapabilityInventory } from './contracts.ts'
import { collectCompatibilityFacts } from './collect-facts.ts'
import { compileCompatibilityDecisions } from './decision-compiler.ts'
import { readSettingsFacts } from './settings-facts.ts'
import { SettingsExecutionAuthority, type ExecutionAuthority } from './execution-authority.ts'
import { compilePolicySnapshot } from './policy-snapshot.ts'
import { projectTools, type ToolProjectionEntry } from './tool-projection.ts'

export { ptcRuntimeActive, registerTool } from './host-features.ts'
export type { ToolProjectionEntry } from './tool-projection.ts'


let startupInventory: CapabilityInventory | undefined

export function compatibilityInventory(): CapabilityInventory | undefined {
  if (startupInventory !== undefined) return startupInventory
  try {
    startupInventory = compileCapabilityInventory(collectCompatibilityFacts())
  } catch { }
  return startupInventory
}

export interface ToolRuntime {
  readonly execution: ExecutionAuthority
  readonly projection: ReadonlyMap<string, ToolProjectionEntry>
  readonly initialPolicyRevision?: string
  readonly authEverUseful: boolean
  readonly policyRevision: () => string | undefined
}

export function readToolSurface(): 'panel' | 'builtin' {
  const declared = (globalThis as unknown as Record<string, unknown>).__dshBrowserSurface
  if (declared === 'builtin') return 'builtin'
  try {
    const raw = readFileSync(settingsPath(), 'utf8').replace(/^\uFEFF/u, '')
    const parsed = JSON.parse(raw) as { browser?: { surface?: unknown; channel?: unknown } }
    const surface = parsed.browser?.surface
    if (surface === 'builtin' || surface === 'panel') return surface
    const channel = parsed.browser?.channel
    if (channel === 'chrome' || channel === 'edge' || channel === 'electron') return 'builtin'
  } catch { }
  if (declared === 'panel') return 'panel'
  return 'panel'
}

export function createToolRuntime(toolNames: readonly string[]): ToolRuntime {
  const settingsStore = new SettingsStore()
  const fallbackCapabilityHash = 'registration-projection-unavailable'
  let capabilityHash = fallbackCapabilityHash
  let initialPolicyRevision: string | undefined
  let projection: ReadonlyMap<string, ToolProjectionEntry> = new Map()
  try {
    const inventory = compatibilityInventory()
    if (inventory !== undefined) {
      capabilityHash = inventory.cacheKey
      const policy = compilePolicySnapshot(readSettingsFacts(), inventory.cacheKey, inventory.generatedAt)
      initialPolicyRevision = policy.revision
      projection = projectTools(toolNames, compileCompatibilityDecisions(inventory, policy))
    }
  } catch { projection = new Map() }
  const execution = new SettingsExecutionAuthority({
    settings: () => settingsStore.get(),
    capabilityHash: () => capabilityHash,
  })
  let authEverUseful = true
  try {
    const gates = execution.current().policy.gates
    authEverUseful = gates.credentialRead || gates.credentialWrite
  } catch { }
  return {
    execution,
    projection,
    ...initialPolicyRevision === undefined ? {} : { initialPolicyRevision },
    authEverUseful,
    policyRevision: () => {
      try { return execution.current().policy.revision } catch { return initialPolicyRevision }
    },
  }
}
