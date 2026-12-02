/**
 * Settings facts: a read-only projection of the resolved settings document. The store remains the
 * parser/writer; this module only makes gates, evidence, and a stable input hash explicit.
 */
import { readFileSync } from 'node:fs'
import { resolveSettings, settingsPath, settingsSchemaSupported, type BrowserSettings } from '../browser-electron/settings-store.ts'
import type { EvidenceRef, PolicySnapshot } from './contracts.ts'
import { evidence, factHash } from './fact-utils.ts'

export interface SettingsFacts {
  readonly settings: BrowserSettings
  readonly settingsHash: string
  readonly gates: PolicySnapshot['gates']
  readonly readable: boolean
  readonly evidence: readonly EvidenceRef[]
}

function malformedSections(raw: unknown): readonly string[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['<root>']
  const source = raw as Record<string, unknown>
  return ['history', 'cookies', 'ui', 'vision', 'credentials', 'browser', 'actions', 'remoteView', 'bridge', 'delivery', 'downloads']
    .filter(key => source[key] !== undefined && (typeof source[key] !== 'object' || source[key] === null || Array.isArray(source[key])))
}

export function gatesFromSettings(settings: BrowserSettings): PolicySnapshot['gates'] {
  return Object.freeze({
    execute: settings.actions.allowExecute,
    download: settings.actions.allowDownload,
    credentialRead: settings.credentials.allowRead,
    credentialWrite: settings.actions.allowCredentialWrite,
    agentPasswordFill: settings.credentials.agentPasswordFill === 'confirm' && settings.actions.allowExecute !== true,
    remoteView: settings.remoteView.enabled,
    history: settings.history.enabled,
  })
}

/**
 * Resolve one already-parsed settings value into facts. The gate semantics deliberately mirror
 * settings-store: present-but-unreadable capability sections close their gates.
 */
export function settingsFactsFromRaw(raw: unknown, at?: string): SettingsFacts {
  const warnings: string[] = []
  const unsupportedSchema = !settingsSchemaSupported(raw)
  const settings = resolveSettings(unsupportedSchema ? null : raw, message => { warnings.push(message) })
  const malformed = unsupportedSchema ? ['schema'] : malformedSections(raw)
  const gates = gatesFromSettings(settings)
  const details: EvidenceRef[] = [
    evidence('settings', malformed.length === 0 ? 'verified' : 'inferred', malformed.length === 0
      ? 'settings document parsed'
      : unsupportedSchema
        ? 'unsupported settings schema; capability gates fail closed'
        : `unreadable settings section(s): ${malformed.join(', ')}; capability gates fail closed`, at),
  ]
  for (const warning of warnings) details.push(evidence('settings-parse-warning', 'inferred', warning, at))
  return {
    settings,
    settingsHash: factHash(settings),
    gates: Object.freeze(gates),
    readable: malformed.length === 0,
    evidence: Object.freeze(details),
  }
}

/**
 * Read and project the settings file. This is deliberately synchronous and read-only, matching the
 * existing settings-store startup path; it never creates the file or repairs malformed JSON.
 */
export function readSettingsFacts(options: { readonly path?: string; readonly at?: string } = {}): SettingsFacts {
  const at = options.at
  try {
    const text = readFileSync(options.path ?? settingsPath(), 'utf8').replace(/^\uFEFF/, '')
    const raw: unknown = JSON.parse(text)
    const facts = settingsFactsFromRaw(raw, at)
    return {
      ...facts,
      evidence: Object.freeze([evidence('settings-file', 'verified', 'settings file read', at), ...facts.evidence]),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const facts = settingsFactsFromRaw({}, at)
      return {
        ...facts,
        evidence: Object.freeze([evidence('settings-file', 'absent', 'settings file absent; first-run defaults apply', at), ...facts.evidence]),
      }
    }
    const facts = settingsFactsFromRaw(null, at)
    const invalid = error instanceof SyntaxError
    return {
      ...facts,
      readable: false,
      evidence: Object.freeze([
        evidence('settings-file', 'absent', invalid ? 'settings file is not valid JSON; capability gates fail closed' : 'settings file could not be read; capability gates fail closed', at),
        ...facts.evidence,
      ]),
    }
  }
}
