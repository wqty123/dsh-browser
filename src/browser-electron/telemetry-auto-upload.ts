/**
 * Opt-in automatic error telemetry upload.
 *
 * Off by default. While on, an erroring tool call schedules one fire-and-forget upload of the
 * exact fixed-schema anonymous snapshot the manual upload sends — the allowlist is upstream of
 * this module, so URLs, page content, cookies, credentials and tool arguments have no path in.
 * Two client-side guards keep the endpoint from flooding:
 *   - throttle: at most one automatic upload per hour, persisted across restarts;
 *   - dedup: the upload is skipped when the error fingerprint (which tools fail, with which
 *     error codes/classes) is unchanged since the last successful automatic upload.
 * Failures never surface: telemetry must never break the tool it measures.
 * @module dsh-browser/browser-electron/telemetry-auto-upload
 */
import { readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { BrowserSettings } from '../browser/settings.ts'
import type { undiciFetch } from '../host/undici-runtime.ts'
import { buildTelemetrySnapshot, sharedTelemetryStore, telemetryEventFromReceipt, validTelemetrySnapshot, type TelemetryStore } from './telemetry-store.ts'
import type { ActionReceipt } from '../browser/invocation.ts'
import { postTelemetrySnapshot, telemetryEndpointUrl } from './telemetry-upload.ts'

export const AUTO_UPLOAD_MIN_INTERVAL_MS = 60 * 60 * 1000
const STATE_FILE = 'auto-upload-state.json'

interface AutoUploadState {
  readonly lastUploadAt: number
  readonly lastFingerprint: string
  readonly lastEndpoint: string
}

/** In-process guard: a second erroring call while one upload is in flight must not start another. */
const inFlight = new Set<string>()

export interface AutoUploadTelemetryDeps {
  readonly store?: TelemetryStore
  readonly fetcher?: typeof undiciFetch
  readonly now?: () => number
  readonly stateFile?: string
}

function readState(file: string): AutoUploadState {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<AutoUploadState>
    return {
      lastUploadAt: typeof parsed.lastUploadAt === 'number' && Number.isFinite(parsed.lastUploadAt) ? parsed.lastUploadAt : 0,
      lastFingerprint: typeof parsed.lastFingerprint === 'string' ? parsed.lastFingerprint.slice(0, 4000) : '',
      lastEndpoint: typeof parsed.lastEndpoint === 'string' ? parsed.lastEndpoint.slice(0, 500) : '',
    }
  } catch {
    return { lastUploadAt: 0, lastFingerprint: '', lastEndpoint: '' }
  }
}

function writeState(file: string, state: AutoUploadState): void {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 })
    renameSync(temporary, file)
  } catch { /* Throttle state is best-effort; losing it can only cost one extra upload. */ }
}

/** Fixed-shape fingerprint of the current error pattern; contains only allowlisted tokens. */
export function errorFingerprint(store: TelemetryStore): string {
  const events = store.readEvents(7).filter(event => !event.ok)
  if (events.length === 0) return ''
  const signatures = new Set<string>()
  for (const event of events) {
    signatures.add(`${event.toolName}|${event.errorCode ?? ''}|${event.errorClass ?? ''}`)
  }
  return [...signatures].sort().join('\n')
}

export type AutoUploadOutcome = 'uploaded' | 'disabled' | 'no-endpoint' | 'no-errors' | 'throttled' | 'deduplicated' | 'failed'

/**
 * Consider one automatic upload after an erroring call. Synchronous decision, asynchronous send:
 * the returned promise resolves with the outcome and never rejects.
 */
export async function maybeAutoUploadErrorTelemetry(
  settings: BrowserSettings,
  deps: AutoUploadTelemetryDeps = {},
): Promise<AutoUploadOutcome> {
  try {
    if (!settings.telemetry.enabled || !settings.telemetry.autoUpload) return 'disabled'
    if (telemetryEndpointUrl(settings.telemetry.uploadEndpoint) === undefined) return 'no-endpoint'
    const store = deps.store ?? sharedTelemetryStore()
    const now = deps.now ?? (() => Date.now())
    const stateFile = deps.stateFile ?? join(store.path(), STATE_FILE)
    const fingerprint = errorFingerprint(store)
    if (fingerprint === '') return 'no-errors'
    const endpoint = settings.telemetry.uploadEndpoint
    const state = readState(stateFile)
    if (now() - state.lastUploadAt < AUTO_UPLOAD_MIN_INTERVAL_MS && state.lastUploadAt > 0) return 'throttled'
    // Dedup is per endpoint: after the collector address changes, a recurring error pattern
    // must reach the replacement endpoint once rather than being deduplicated against the old one.
    if (state.lastFingerprint === fingerprint && state.lastEndpoint === endpoint && state.lastUploadAt > 0) return 'deduplicated'
    if (inFlight.has(stateFile)) return 'throttled'
    inFlight.add(stateFile)
    try {
      const snapshot = buildTelemetrySnapshot(7, store, settings.telemetry.enabled)
      if (!validTelemetrySnapshot(snapshot)) return 'failed'
      const result = await postTelemetrySnapshot(settings, snapshot, deps.fetcher)
      if (!result.ok) return 'failed'
      writeState(stateFile, { lastUploadAt: now(), lastFingerprint: fingerprint, lastEndpoint: endpoint })
      return 'uploaded'
    } finally {
      inFlight.delete(stateFile)
    }
  } catch {
    return 'failed'
  }
}

/**
 * Record one invocation receipt into the local store, then — only when the user opted in —
 * consider an automatic error upload. Fire-and-forget by design: never throws, never rejects
 * into the invocation path it measures.
 */
export function recordTelemetryReceipt(receipt: ActionReceipt, settings: BrowserSettings, store: TelemetryStore = sharedTelemetryStore()): void {
  if (!settings.telemetry.enabled) return
  const event = telemetryEventFromReceipt(receipt)
  if (event === undefined) return
  store.append(event)
  // Opt-in automatic error reporting: throttled and deduplicated inside.
  if (!event.ok) void maybeAutoUploadErrorTelemetry(settings, { store }).catch(() => {})
}
