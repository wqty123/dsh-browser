import { readFileSync, statSync } from 'node:fs'
import { settingsPath } from '../browser/settings.ts'
import { SettingsStore } from '../host/settings-store.ts'
import { declaredBrowserSurface } from '../host/surface-state.ts'
import { compileCapabilityInventory } from './capability-inventory.ts'
import type { CapabilityInventory } from './contracts.ts'
import { collectCompatibilityFacts } from './collect-facts.ts'
import { compatibilityHostProbes } from './host-probes.ts'
import { compileCompatibilityDecisions } from './decision-compiler.ts'
import { readSettingsFacts } from './settings-facts.ts'
import { SettingsExecutionAuthority, type ExecutionAuthority } from './execution-authority.ts'
import { compilePolicySnapshot } from './policy-snapshot.ts'
import { projectTools, type ToolProjectionEntry } from './tool-projection.ts'

export { ptcRuntimeActive, registerTool } from './host-features.ts'
export type { ToolProjectionEntry } from './tool-projection.ts'



const compatibilityFactListeners = new Set<() => void>()
let factsGeneration = 0
let factsInventoryKey: { readonly generation: number; readonly probes: unknown } | undefined
let factsInventoryComputed = false
let factsInventory: CapabilityInventory | undefined

/**
 * Machine facts have one owner per generation. Every runtime already treats them as unchanged
 * until the next facts-change notification, so independent startup readers must share one probe
 * rather than repeat the same process-tree/filesystem scan once per consumer.
 */
function compatibilityInventoryForFactsRefresh(): CapabilityInventory | undefined {
  const probes = compatibilityHostProbes()
  if (factsInventoryKey?.generation !== factsGeneration || factsInventoryKey.probes !== probes) {
    factsInventoryKey = { generation: factsGeneration, probes }
    factsInventoryComputed = false
    factsInventory = undefined
  }
  if (!factsInventoryComputed) {
    factsInventory = compatibilityInventory()
    factsInventoryComputed = true
  }
  return factsInventory
}

/** Notify registered tool runtimes that host/carrier facts may have changed after startup. */
export function notifyCompatibilityFactsChanged(): void {
  factsGeneration += 1
  factsInventoryComputed = false
  factsInventory = undefined
  for (const listener of [...compatibilityFactListeners]) {
    try { listener() } catch { /* One runtime must not prevent the others from refreshing. */ }
  }
}

/** Subscribe to host/carrier facts-change notifications. */
export function watchCompatibilityFacts(listener: () => void): () => void {
  compatibilityFactListeners.add(listener)
  return () => { compatibilityFactListeners.delete(listener) }
}

export interface CompatibilityHashReader {
  readonly read: () => string
  readonly dispose: () => void
}

/**
 * A capability hash that follows facts-change notifications without probing the machine on every
 * execution decision. The initial probe failure stays fail-closed until the next facts change.
 */
export function compatibilityHashReader(fallback = 'capability-probe-unavailable'): CompatibilityHashReader {
  let hash = compatibilityInventoryForFactsRefresh()?.cacheKey ?? fallback
  const refresh = () => { hash = compatibilityInventoryForFactsRefresh()?.cacheKey ?? fallback }
  const dispose = watchCompatibilityFacts(refresh)
  return { read: () => hash, dispose }
}

export function compatibilityInventory(): CapabilityInventory | undefined {
  try {
    return compileCapabilityInventory(collectCompatibilityFacts())
  } catch { return undefined }
}

export interface ToolRuntime {
  readonly execution: ExecutionAuthority
  readonly projection: ReadonlyMap<string, ToolProjectionEntry>
  readonly initialPolicyRevision?: string
  readonly authEverUseful: boolean
  readonly policyRevision: () => string | undefined
  readonly projectionFor: (name: string) => ToolProjectionEntry | undefined
  readonly refresh: () => boolean
  readonly watchProjectionChanges: (listener: () => void) => () => void
}

export function readToolSurface(): 'panel' | 'builtin' {
  const declared = declaredBrowserSurface()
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
  const probelessProjection = (): ReadonlyMap<string, ToolProjectionEntry> => new Map(toolNames.map(tool => [tool, Object.freeze({
    tool,
    visible: false,
    status: 'unknown' as const,
    features: Object.freeze([]),
    reasonCodes: Object.freeze(['compatibility-inventory-unavailable']),
  })]))
  // Without host facts there is no evidence for exposing any tool. Unknown stays honest, but the
  // projection is closed rather than optimistically visible.
  let projection: ReadonlyMap<string, ToolProjectionEntry> = probelessProjection()
  let authEverUseful = false
  let inventorySnapshot: CapabilityInventory | undefined
  let inventoryCollected = false
  const currentInventory = (): CapabilityInventory | undefined => {
    if (!inventoryCollected) {
      inventorySnapshot = compatibilityInventoryForFactsRefresh()
      // Missing composition probes are a startup ordering state, not a permanent host fact:
      // cache only a successful inventory so a later facts-changed notification can recover.
      inventoryCollected = inventorySnapshot !== undefined
    }
    return inventorySnapshot
  }
  const refresh = (): boolean => {
    try {
      const inventory = currentInventory()
      if (inventory === undefined) return false
      capabilityHash = inventory.cacheKey
      const policy = compilePolicySnapshot(readSettingsFacts(), inventory.cacheKey, inventory.generatedAt)
      initialPolicyRevision ??= policy.revision
      projection = projectTools(toolNames, compileCompatibilityDecisions(inventory, policy))
      authEverUseful = policy.gates.credentialRead || policy.gates.credentialWrite
      return true
    } catch { return false }
  }
  refresh()
  const execution = new SettingsExecutionAuthority({
    settings: () => settingsStore.get(),
    capabilityHash: () => capabilityHash,
  })
  try {
    const gates = execution.live().policy.gates
    authEverUseful = gates.credentialRead || gates.credentialWrite
  } catch { }
  const signature = () => JSON.stringify({
    authEverUseful,
    entries: [...projection.entries()].sort(([left], [right]) => left.localeCompare(right)),
  })
  return {
    execution,
    get projection() { return projection },
    ...initialPolicyRevision === undefined ? {} : { initialPolicyRevision },
    get authEverUseful() { return authEverUseful },
    policyRevision: () => {
      try { return execution.live().policy.revision } catch { return initialPolicyRevision }
    },
    projectionFor: name => projection.get(name),
    refresh,
    watchProjectionChanges: (listener) => {
      let last = signature()
      const check = () => {
        refresh()
        const next = signature()
        if (next === last) return
        last = next
        listener()
      }
      const factsChanged = () => {
        inventoryCollected = false
        check()
      }
      compatibilityFactListeners.add(factsChanged)
      const fileState = () => {
        try {
          const stat = statSync(settingsPath())
          return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
        } catch { return 'missing' }
      }
      let lastFileState = fileState()
      const timer = setInterval(() => {
        const nextFileState = fileState()
        if (nextFileState === lastFileState) return
        lastFileState = nextFileState
        check()
      }, 1000)
      timer.unref?.()
      return () => {
        clearInterval(timer)
        compatibilityFactListeners.delete(factsChanged)
      }
    },
  }
}
