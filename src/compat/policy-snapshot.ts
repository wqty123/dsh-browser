/** Compile immutable policy snapshots from settings facts and capability input hashes. */
import { POLICY_SCHEMA, type PolicySnapshot } from './contracts.ts'
import type { SettingsFacts } from './settings-facts.ts'
import { factHash } from './fact-utils.ts'

/**
 * Settings gates become immutable policy. The capability hash is part of the revision so a policy
 * consumer can tell exactly which fact inputs it was compiled against.
 */
export function compilePolicySnapshot(settings: SettingsFacts, capabilityHash: string, createdAt = new Date().toISOString()): PolicySnapshot {
  const browser = {
    channel: settings.settings.browser.channel,
    headless: settings.settings.browser.headless,
    systemProfile: settings.settings.browser.systemProfile,
    allowHandoff: settings.settings.browser.allowHandoff,
    quiet: settings.settings.ui.quiet,
  } as const
  const revision = factHash({ settingsHash: settings.settingsHash, capabilityHash, gates: settings.gates, browser })
  return {
    schema: POLICY_SCHEMA,
    revision,
    settingsHash: settings.settingsHash,
    capabilityHash,
    gates: settings.gates,
    browser,
    createdAt,
  }
}
