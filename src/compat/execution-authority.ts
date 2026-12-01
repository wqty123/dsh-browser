import { AsyncLocalStorage } from 'node:async_hooks'

import type { BrowserSettings } from '../browser-electron/settings-store.ts'
import type { ExecutionSnapshot } from './contracts.ts'
import { compileExecutionSnapshot } from './execution.ts'
import { factHash } from './fact-utils.ts'
import { compilePolicySnapshot } from './policy-snapshot.ts'
import { compileRuntimePreferencesSnapshot } from './runtime-preferences.ts'
import { gatesFromSettings, type SettingsFacts } from './settings-facts.ts'

export interface ExecutionAuthority {
  current(): ExecutionSnapshot
  live(): ExecutionSnapshot
}

const activeExecution = new AsyncLocalStorage<ExecutionSnapshot>()

export function runWithExecutionSnapshot<T>(snapshot: ExecutionSnapshot, run: () => T): T {
  return activeExecution.run(snapshot, run)
}

export interface ExecutionAuthorityInput {
  readonly settings: () => BrowserSettings
  readonly capabilityHash: string | (() => string)
  readonly now?: () => string
}

function factsForExecution(settings: BrowserSettings): SettingsFacts {
  return {
    settings,
    settingsHash: factHash(settings),
    gates: gatesFromSettings(settings),
    readable: true,
    evidence: Object.freeze([]),
  }
}

export class SettingsExecutionAuthority implements ExecutionAuthority {
  private cachedKey: string | undefined
  private cached: ExecutionSnapshot | undefined

  private readonly input: ExecutionAuthorityInput

  constructor(input: ExecutionAuthorityInput) {
    this.input = input
  }

  current(): ExecutionSnapshot {
    return activeExecution.getStore() ?? this.live()
  }

  live(): ExecutionSnapshot {
    const settings = this.input.settings()
    const capabilityHash = typeof this.input.capabilityHash === 'function'
      ? this.input.capabilityHash()
      : this.input.capabilityHash
    const facts = factsForExecution(settings)
    const key = `${facts.settingsHash}\n${capabilityHash}`
    if (this.cached !== undefined && this.cachedKey === key) return this.cached
    const at = this.input.now?.() ?? new Date().toISOString()
    const policy = compilePolicySnapshot(facts, capabilityHash, at)
    const preferences = compileRuntimePreferencesSnapshot(settings, at)
    const execution = compileExecutionSnapshot(policy, preferences, at)
    this.cachedKey = key
    this.cached = execution
    return execution
  }
}

export function executionAuthorityForSettings(settings: () => BrowserSettings, capabilityHash = 'static-settings'): ExecutionAuthority {
  return new SettingsExecutionAuthority({ settings, capabilityHash })
}
