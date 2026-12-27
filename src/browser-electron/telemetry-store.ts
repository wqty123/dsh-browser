/**
 * Local anonymous browser-tool telemetry.
 *
 * Events are an action skeleton only. Every writer passes through one fixed allowlist, so URLs,
 * hostnames, page text, typed input, cookies, credentials, paths, user names, tool arguments and
 * result values physically have no field through which they can enter the JSONL log. Recording is
 * local by default; uploading is a separate explicit route and never happens here.
 * @module dsh-browser/browser-electron/telemetry-store
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { dshHome } from '../host/paths.ts'
import type { ActionReceipt } from '../browser/invocation.ts'

export const TELEMETRY_SNAPSHOT_SCHEMA = 'dsh-browser.telemetry-snapshot/v1'
export const TELEMETRY_RETENTION_DAYS = 14
export const TELEMETRY_MAX_BYTES = 5 * 1024 * 1024
export const TELEMETRY_SNAPSHOT_MAX_BYTES = 16 * 1024

const SURFACES = new Set(['dual', 'core', 'code', 'tools'])
const OS_FAMILY = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform
const PLUGIN_VERSION: string = (() => {
  try {
    const manifest = createRequire(import.meta.url)('../../package.json') as { version?: unknown }
    return typeof manifest.version === 'string' && /^[A-Za-z0-9.+-]{1,40}$/u.test(manifest.version) ? manifest.version : 'unknown'
  } catch { return 'unknown' }
})()

export interface TelemetryEvent {
  readonly ts: string
  readonly pluginVersion: string
  readonly carrier: 'builtin' | 'system'
  readonly surface: 'dual' | 'core' | 'code' | 'tools'
  readonly toolName: string
  readonly durationMs: number
  readonly ok: boolean
  readonly errorCode?: string
  readonly errorClass?: string
  readonly staleRef: boolean
  readonly repeatedFailure: boolean
  readonly takeoverTriggered: boolean
  readonly outputBytes: number
  readonly artifactWritten: boolean
}

export interface TelemetryToolAggregate {
  readonly total: number
  readonly ok: number
  readonly error: number
  readonly staleRef: number
  readonly repeatedFailure: number
  readonly takeoverTriggered: number
  readonly artifactWritten: number
  readonly outputBytes: number
  readonly p50Ms: number
  readonly p95Ms: number
}

export interface TelemetrySnapshot {
  readonly schema: typeof TELEMETRY_SNAPSHOT_SCHEMA
  readonly generatedAt: string
  readonly windowDays: number
  readonly recordingEnabled: boolean
  readonly pluginVersion: string
  readonly carrier: 'builtin' | 'system' | 'mixed' | 'unknown'
  readonly surface: 'dual' | 'core' | 'code' | 'tools' | 'mixed' | 'unknown'
  readonly environment: {
    readonly osFamily: string
    readonly nodeMajor: number
    readonly electronMajor?: number
  }
  readonly totalCalls: number
  readonly okCalls: number
  readonly errorCalls: number
  readonly rates: {
    readonly error: number
    readonly staleRef: number
    readonly repeatedFailure: number
    readonly takeover: number
    readonly artifactWritten: number
  }
  readonly perTool: Readonly<Record<string, TelemetryToolAggregate>>
  readonly topErrorCodes: readonly { readonly code: string; readonly count: number }[]
  readonly topErrorClasses: readonly { readonly name: string; readonly count: number }[]
  readonly truncated: boolean
}

export function telemetryRoot(): string {
  return join(dshHome(), 'dsh-browser', 'telemetry')
}

function machineToken(value: unknown, max = 80): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[^A-Za-z0-9_.:-]/gu, '').slice(0, max)
  return cleaned === '' ? undefined : cleaned
}

const ERROR_TOKEN_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/u

function errorToken(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  return ERROR_TOKEN_PATTERN.test(value) ? value : 'unknown_error'
}

function minuteIso(value: number | string | Date): string {
  const date = value instanceof Date ? value : new Date(value)
  const at = Number.isFinite(date.getTime()) ? date : new Date()
  at.setSeconds(0, 0)
  return at.toISOString()
}

function nonNegativeInteger(value: unknown, fallback = 0, max = 10_000_000): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.min(max, Math.round(value)))
}

function booleanValue(value: unknown): boolean {
  return value === true
}

function carrierKind(value: unknown): 'builtin' | 'system' {
  const carrier = typeof value === 'string' ? value.toLowerCase() : ''
  return /(?:system|chrome|edge|cdp|extension)/u.test(carrier) ? 'system' : 'builtin'
}

function validToolName(value: unknown): string | undefined {
  const token = machineToken(value, 100)
  if (token === undefined || !/^(?:dsh_browser_|write_artifact|load_tools|code)/u.test(token)) return undefined
  return token
}

/** Build one strictly allowlisted event. Unknown input keys are not copied at all. */
export function telemetryEvent(input: {
  readonly ts?: unknown
  readonly pluginVersion?: unknown
  readonly carrier?: unknown
  readonly surface?: unknown
  readonly toolName?: unknown
  readonly durationMs?: unknown
  readonly ok?: unknown
  readonly errorCode?: unknown
  readonly errorClass?: unknown
  readonly staleRef?: unknown
  readonly repeatedFailure?: unknown
  readonly takeoverTriggered?: unknown
  readonly outputBytes?: unknown
  readonly artifactWritten?: unknown
}): TelemetryEvent | undefined {
  const toolName = validToolName(input.toolName)
  if (toolName === undefined) return undefined
  const surface = typeof input.surface === 'string' && SURFACES.has(input.surface) ? input.surface as TelemetryEvent['surface'] : undefined
  if (surface === undefined) return undefined
  const version = machineToken(input.pluginVersion, 40) ?? PLUGIN_VERSION
  const errorCode = errorToken(input.errorCode)
  const errorClass = errorToken(input.errorClass)
  const event: TelemetryEvent = {
    ts: minuteIso(typeof input.ts === 'string' || typeof input.ts === 'number' || input.ts instanceof Date ? input.ts : Date.now()),
    pluginVersion: version,
    carrier: carrierKind(input.carrier),
    surface,
    toolName,
    durationMs: nonNegativeInteger(input.durationMs),
    ok: booleanValue(input.ok),
    ...errorCode === undefined ? {} : { errorCode },
    ...errorClass === undefined ? {} : { errorClass },
    staleRef: booleanValue(input.staleRef),
    repeatedFailure: booleanValue(input.repeatedFailure),
    takeoverTriggered: booleanValue(input.takeoverTriggered),
    outputBytes: nonNegativeInteger(input.outputBytes),
    artifactWritten: booleanValue(input.artifactWritten),
  }
  return event
}

/** Project one sanitized invocation receipt into telemetry's narrower schema. */
export function telemetryEventFromReceipt(receipt: ActionReceipt): TelemetryEvent | undefined {
  if (receipt.outcome === 'running') return undefined
  const started = Date.parse(receipt.startedAt)
  const finished = Date.parse(receipt.finishedAt ?? receipt.startedAt)
  return telemetryEvent({
    ts: finished,
    carrier: receipt.carrier,
    surface: receipt.surface,
    toolName: receipt.tool,
    durationMs: Number.isFinite(started) && Number.isFinite(finished) ? finished - started : 0,
    ok: receipt.outcome === 'ok',
    errorCode: receipt.errorCode,
    errorClass: receipt.errorClass,
    staleRef: receipt.staleRef,
    repeatedFailure: receipt.repeatedFailure,
    takeoverTriggered: receipt.takeoverTriggered,
    outputBytes: receipt.outputBytes,
    artifactWritten: receipt.artifactWritten,
  })
}

const EVENT_KEYS = new Set(['ts', 'pluginVersion', 'carrier', 'surface', 'toolName', 'durationMs', 'ok', 'errorCode', 'errorClass', 'staleRef', 'repeatedFailure', 'takeoverTriggered', 'outputBytes', 'artifactWritten'])

function migrateLegacyErrorTokens(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  const event = { ...value as Record<string, unknown> }
  for (const key of ['errorCode', 'errorClass'] as const) {
    const token = event[key]
    if (typeof token === 'string' && token !== '' && !ERROR_TOKEN_PATTERN.test(token)) event[key] = 'unknown_error'
    else if (token !== undefined && typeof token !== 'string') delete event[key]
  }
  return event
}

function validEvent(value: unknown): value is TelemetryEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (!Object.keys(value).every(key => EVENT_KEYS.has(key))) return false
  const event = value as Partial<TelemetryEvent>
  return typeof event.ts === 'string' && /T\d{2}:\d{2}:00(?:\.000)?Z$/u.test(event.ts)
    && typeof event.pluginVersion === 'string' && machineToken(event.pluginVersion, 40) === event.pluginVersion
    && (event.carrier === 'builtin' || event.carrier === 'system')
    && typeof event.surface === 'string' && SURFACES.has(event.surface)
    && typeof event.toolName === 'string' && validToolName(event.toolName) === event.toolName
    && typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) && event.durationMs >= 0
    && typeof event.ok === 'boolean'
    && (event.errorCode === undefined || ERROR_TOKEN_PATTERN.test(event.errorCode))
    && (event.errorClass === undefined || ERROR_TOKEN_PATTERN.test(event.errorClass))
    && typeof event.staleRef === 'boolean'
    && typeof event.repeatedFailure === 'boolean'
    && typeof event.takeoverTriggered === 'boolean'
    && typeof event.outputBytes === 'number' && Number.isFinite(event.outputBytes) && event.outputBytes >= 0
    && typeof event.artifactWritten === 'boolean'
}

interface TelemetryFile {
  readonly path: string
  readonly bytes: number
  readonly mtimeMs: number
  readonly dayMs: number
}

export class TelemetryStore {
  private readonly root: string
  private readonly maxAgeDays: number
  private readonly maxBytes: number

  constructor(root = telemetryRoot(), limits: { maxAgeDays?: number; maxBytes?: number } = {}) {
    this.root = root
    this.maxAgeDays = limits.maxAgeDays ?? TELEMETRY_RETENTION_DAYS
    this.maxBytes = limits.maxBytes ?? TELEMETRY_MAX_BYTES
  }

  path(): string {
    return this.root
  }

  append(input: Parameters<typeof telemetryEvent>[0]): boolean {
    const event = telemetryEvent(input)
    if (event === undefined) return false
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      const day = event.ts.slice(0, 10)
      const file = join(this.root, `events-${day}.jsonl`)
      appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 })
      try { chmodSync(file, 0o600) } catch { /* Windows mode bits are best effort. */ }
      this.prune()
      return true
    } catch {
      return false
    }
  }

  clear(): boolean {
    try {
      rmSync(this.root, { recursive: true, force: true })
      return !existsSync(this.root)
    } catch {
      return false
    }
  }

  files(): TelemetryFile[] {
    let names: string[] = []
    try { names = readdirSync(this.root) } catch { return [] }
    const files: TelemetryFile[] = []
    for (const name of names) {
      if (!/^events-\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name)) continue
      const path = join(this.root, name)
      try {
        const stat = statSync(path)
        const dayMs = Date.parse(`${name.slice(7, 17)}T00:00:00.000Z`)
        if (stat.isFile()) files.push({ path, bytes: stat.size, mtimeMs: stat.mtimeMs, dayMs })
      } catch { /* A concurrently pruned file is already gone. */ }
    }
    return files.sort((left, right) => left.dayMs - right.dayMs || left.mtimeMs - right.mtimeMs)
  }

  prune(): void {
    try {
      const cutoffDay = new Date(Date.now() - (this.maxAgeDays - 1) * 86_400_000).toISOString().slice(0, 10)
      const cutoff = Date.parse(`${cutoffDay}T00:00:00.000Z`)
      let files = this.files()
      for (const file of [...files]) {
        if (file.dayMs < cutoff) {
          rmSync(file.path, { force: true })
          files = files.filter(row => row !== file)
        }
      }
      let bytes = files.reduce((sum, file) => sum + file.bytes, 0)
      for (const file of files) {
        if (bytes <= this.maxBytes) break
        rmSync(file.path, { force: true })
        bytes -= file.bytes
      }
    } catch { /* Retention is best-effort and must never affect the tool being measured. */ }
  }

  readEvents(days = 7): TelemetryEvent[] {
    this.prune()
    const cutoff = Date.now() - Math.max(1, Math.min(365, Math.floor(days))) * 86_400_000
    const events: TelemetryEvent[] = []
    for (const file of this.files()) {
      let raw = ''
      try { raw = readFileSync(file.path, 'utf8') } catch { continue }
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        try {
          const parsed = migrateLegacyErrorTokens(JSON.parse(trimmed) as unknown)
          if (validEvent(parsed) && Date.parse(parsed.ts) >= cutoff) events.push(parsed)
        } catch { /* Drop a crash-truncated row, not the file. */ }
      }
    }
    return events
  }
}

let shared: TelemetryStore | undefined

export function sharedTelemetryStore(): TelemetryStore {
  const root = telemetryRoot()
  if (shared === undefined || shared.path() !== root) shared = new TelemetryStore(root)
  return shared
}

function percentile(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1))
  return sorted[index]
}

function rate(part: number, total: number): number {
  return total <= 0 ? 0 : Math.round((part / total) * 1000) / 1000
}

function dominant<T extends string>(events: readonly TelemetryEvent[], pick: (event: TelemetryEvent) => T, values: readonly T[]): T | 'mixed' | 'unknown' {
  const seen = new Set<T>()
  for (const event of events) {
    const value = pick(event)
    if (values.includes(value)) seen.add(value)
  }
  if (seen.size === 0) return 'unknown'
  if (seen.size > 1) return 'mixed'
  return [...seen][0]
}

function aggregateSnapshot(events: readonly TelemetryEvent[], days: number, recordingEnabled: boolean, truncated = false): TelemetrySnapshot {
  const perTool = new Map<string, { total: number; ok: number; error: number; staleRef: number; repeatedFailure: number; takeoverTriggered: number; artifactWritten: number; outputBytes: number; durations: number[] }>()
  const errorCodes = new Map<string, number>()
  const errorClasses = new Map<string, number>()
  let okCalls = 0
  let staleRef = 0
  let repeatedFailure = 0
  let takeover = 0
  let artifactWritten = 0
  for (const event of events) {
    const row = perTool.get(event.toolName) ?? { total: 0, ok: 0, error: 0, staleRef: 0, repeatedFailure: 0, takeoverTriggered: 0, artifactWritten: 0, outputBytes: 0, durations: [] }
    row.total += 1
    if (event.ok) row.ok += 1
    else row.error += 1
    if (event.staleRef) row.staleRef += 1
    if (event.repeatedFailure) row.repeatedFailure += 1
    if (event.takeoverTriggered) row.takeoverTriggered += 1
    if (event.artifactWritten) row.artifactWritten += 1
    row.outputBytes += event.outputBytes
    row.durations.push(event.durationMs)
    perTool.set(event.toolName, row)
    if (event.ok) okCalls += 1
    if (event.staleRef) staleRef += 1
    if (event.repeatedFailure) repeatedFailure += 1
    if (event.takeoverTriggered) takeover += 1
    if (event.artifactWritten) artifactWritten += 1
    if (event.errorCode !== undefined) errorCodes.set(event.errorCode, (errorCodes.get(event.errorCode) ?? 0) + 1)
    if (event.errorClass !== undefined) errorClasses.set(event.errorClass, (errorClasses.get(event.errorClass) ?? 0) + 1)
  }
  const perToolOut: Record<string, TelemetryToolAggregate> = {}
  for (const [tool, row] of [...perTool.entries()].sort((left, right) => right[1].total - left[1].total || left[0].localeCompare(right[0]))) {
    perToolOut[tool] = Object.freeze({
      total: row.total,
      ok: row.ok,
      error: row.error,
      staleRef: row.staleRef,
      repeatedFailure: row.repeatedFailure,
      takeoverTriggered: row.takeoverTriggered,
      artifactWritten: row.artifactWritten,
      outputBytes: row.outputBytes,
      p50Ms: percentile(row.durations, 50),
      p95Ms: percentile(row.durations, 95),
    })
  }
  const versions = process.versions
  const electronMajor = typeof versions.electron === 'string' ? Number.parseInt(versions.electron, 10) : Number.NaN
  return {
    schema: TELEMETRY_SNAPSHOT_SCHEMA,
    generatedAt: minuteIso(Date.now()),
    windowDays: Math.max(1, Math.min(365, Math.floor(days))),
    recordingEnabled,
    pluginVersion: PLUGIN_VERSION,
    carrier: dominant(events, event => event.carrier, ['builtin', 'system']),
    surface: dominant(events, event => event.surface, ['dual', 'core', 'code', 'tools']),
    environment: {
      osFamily: OS_FAMILY,
      nodeMajor: Number.parseInt(versions.node, 10) || 0,
      ...Number.isFinite(electronMajor) ? { electronMajor } : {},
    },
    totalCalls: events.length,
    okCalls,
    errorCalls: events.length - okCalls,
    rates: {
      error: rate(events.length - okCalls, events.length),
      staleRef: rate(staleRef, events.length),
      repeatedFailure: rate(repeatedFailure, events.length),
      takeover: rate(takeover, events.length),
      artifactWritten: rate(artifactWritten, events.length),
    },
    perTool: Object.freeze(perToolOut),
    topErrorCodes: Object.freeze([...errorCodes.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, 20).map(([code, count]) => Object.freeze({ code, count }))),
    topErrorClasses: Object.freeze([...errorClasses.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, 20).map(([name, count]) => Object.freeze({ name, count }))),
    truncated,
  }
}

/** Aggregate recent events into a bounded fixed-schema anonymous snapshot. */
export function buildTelemetrySnapshot(days = 7, store: TelemetryStore = sharedTelemetryStore(), recordingEnabled = true): TelemetrySnapshot {
  const events = store.readEvents(days)
  let snapshot = aggregateSnapshot(events, days, recordingEnabled)
  if (Buffer.byteLength(JSON.stringify(snapshot)) <= TELEMETRY_SNAPSHOT_MAX_BYTES) return snapshot
  const topTools = Object.entries(snapshot.perTool).sort((left, right) => right[1].total - left[1].total).slice(0, 20)
  snapshot = { ...snapshot, perTool: Object.freeze(Object.fromEntries(topTools)), topErrorCodes: snapshot.topErrorCodes.slice(0, 10), topErrorClasses: snapshot.topErrorClasses.slice(0, 10), truncated: true }
  if (Buffer.byteLength(JSON.stringify(snapshot)) <= TELEMETRY_SNAPSHOT_MAX_BYTES) return snapshot
  return { ...snapshot, perTool: Object.freeze({}), truncated: true }
}

const SNAPSHOT_ROOT_KEYS = new Set(['schema', 'generatedAt', 'windowDays', 'recordingEnabled', 'pluginVersion', 'carrier', 'surface', 'environment', 'totalCalls', 'okCalls', 'errorCalls', 'rates', 'perTool', 'topErrorCodes', 'topErrorClasses', 'truncated'])
const SNAPSHOT_ENV_KEYS = new Set(['osFamily', 'nodeMajor', 'electronMajor'])
const SNAPSHOT_RATE_KEYS = new Set(['error', 'staleRef', 'repeatedFailure', 'takeover', 'artifactWritten'])
const SNAPSHOT_TOOL_KEYS = new Set(['total', 'ok', 'error', 'staleRef', 'repeatedFailure', 'takeoverTriggered', 'artifactWritten', 'outputBytes', 'p50Ms', 'p95Ms'])

function keysOnly(value: object, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every(key => allowed.has(key))
}

function keysExactly(value: object, allowed: ReadonlySet<string>): boolean {
  const keys = Object.keys(value)
  return keys.length === allowed.size && keys.every(key => allowed.has(key))
}

function finiteNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Validate the fixed upload schema and reject unknown keys before anything leaves the machine. */
export function validTelemetrySnapshot(value: unknown): value is TelemetrySnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const snapshot = value as TelemetrySnapshot
  if (!keysExactly(snapshot, SNAPSHOT_ROOT_KEYS)) return false
  if (snapshot.schema !== TELEMETRY_SNAPSHOT_SCHEMA || typeof snapshot.generatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/u.test(snapshot.generatedAt)
    || !finiteNumber(snapshot.windowDays) || typeof snapshot.recordingEnabled !== 'boolean'
    || typeof snapshot.pluginVersion !== 'string' || machineToken(snapshot.pluginVersion, 40) !== snapshot.pluginVersion
    || !['builtin', 'system', 'mixed', 'unknown'].includes(String(snapshot.carrier))
    || !['dual', 'core', 'code', 'tools', 'mixed', 'unknown'].includes(String(snapshot.surface))
    || !finiteNumber(snapshot.totalCalls) || !finiteNumber(snapshot.okCalls) || !finiteNumber(snapshot.errorCalls)
    || typeof snapshot.truncated !== 'boolean') return false
  if (typeof snapshot.environment !== 'object' || snapshot.environment === null || !keysOnly(snapshot.environment, SNAPSHOT_ENV_KEYS)
    || typeof snapshot.environment.osFamily !== 'string' || machineToken(snapshot.environment.osFamily, 32) !== snapshot.environment.osFamily
    || !finiteNumber(snapshot.environment.nodeMajor)
    || (snapshot.environment.electronMajor !== undefined && !finiteNumber(snapshot.environment.electronMajor))) return false
  if (typeof snapshot.rates !== 'object' || snapshot.rates === null || !keysExactly(snapshot.rates, SNAPSHOT_RATE_KEYS)
    || Object.values(snapshot.rates).some(rateValue => !finiteNumber(rateValue) || Number(rateValue) > 1)) return false
  if (typeof snapshot.perTool !== 'object' || snapshot.perTool === null || Array.isArray(snapshot.perTool)) return false
  for (const [tool, row] of Object.entries(snapshot.perTool)) {
    if (validToolName(tool) !== tool || typeof row !== 'object' || row === null || Array.isArray(row) || !keysExactly(row, SNAPSHOT_TOOL_KEYS)) return false
    if (Object.values(row).some(item => !finiteNumber(item))) return false
  }
  const validRankedRows = (rows: unknown, key: 'code' | 'name'): boolean => {
    if (!Array.isArray(rows) || rows.length > 20) return false
    for (const row of rows) {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) return false
      const record = row as Record<string, unknown>
      if (!keysExactly(record, new Set([key, 'count'])) || typeof record[key] !== 'string' || !ERROR_TOKEN_PATTERN.test(record[key]) || !finiteNumber(record.count)) return false
    }
    return true
  }
  if (!validRankedRows(snapshot.topErrorCodes, 'code') || !validRankedRows(snapshot.topErrorClasses, 'name')) return false
  return true
}
