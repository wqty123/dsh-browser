import { referenceTextContent, renderReferenceText, MAX_REFERENCE_TEXT } from '../reference-text.ts'
import type { WebReferenceSources } from './web-sources.ts'
import type { VersionStatus, VisibleCaptureMeta, VisibleCaptureResult, VisibleClip } from './visible.ts'
import type {
  BrowserReference,
  BrowserReferenceCarrier,
  BrowserReferenceEntry,
  BrowserReferenceOrigin,
  BrowserReferenceTarget,
} from './types.ts'
import type { RawCaptureResult } from './page-script.ts'

/** One call into the page; the host supplies this from its carrier. */
export interface ReferenceEvaluateRequest {
  readonly script: string
  readonly args?: readonly unknown[]
  readonly timeoutMs?: number
}

/** The browser capabilities the service needs, and nothing else. */
export interface ReferenceHost {
  /** Evaluate a page script; the value may be the script's JSON string. */
  evaluate(sessionId: string, request: ReferenceEvaluateRequest, signal?: AbortSignal): Promise<unknown>
  /** Whether the owning browser session is still alive. */
  exists(sessionId: string): boolean
  /** Save one URL to a local file with the session's cookies, when the carrier can. */
  download?(sessionId: string, url: string, savePath: string, signal?: AbortSignal): Promise<void>
  /** Save one image a Web sidebar page loaded, fetched the way the guest proxy loaded it; a frozen Web capture has no browser session. */
  fetchWebImage?(url: string, savePath: string, web: WebImageContext, signal?: AbortSignal): Promise<void>
  /**
   * Capture a clipped, read-only visible-region screenshot. Optional: a host
   * without this capability keeps the source-image / rasterised-image paths.
   */
  captureVisible?(sessionId: string, clip: VisibleClip, signal?: AbortSignal): Promise<VisibleCaptureResult>
  now?(): Date
  newId?(): string
}

export type ImagePolicy = {
  readonly verifyImageVersion: boolean
  readonly allowVisibleSnapshot: boolean
  /** Set for a frozen Web capture: its images come from the page's own URLs, never a browser session. */
  readonly web?: WebImageContext
}

type WebImageContext = {
  /** The Host the capture reached DSH on: the guest proxy refuses it as a target, so this fetch does too. */
  readonly dshHost?: string
}

export type MaterializedAsset = {
  assetKey: string
  representation: 'source-image' | 'rasterized-image' | 'visible-snapshot'
  versionStatus?: VersionStatus
  visible?: VisibleCaptureMeta
}

export interface ReferenceCaptureAction {
  readonly windowId: string
  readonly entry: 'native-menu' | 'page-overlay'
  readonly frameSelector?: string
  /** The image/table this action named, even if the selection collapsed. */
  readonly target?: BrowserReferenceTarget
  /** Optional note the human typed in the selection bar (three-state §3). */
  readonly comment?: string
  /**
   * Selection text frozen by the page bar before its comment field took focus.
   * When the live selection is already collapsed, this is what the capture
   * locates (and what keeps the reference from silently capturing nothing).
   */
  readonly selectionText?: string
  /**
   * The COMPLETE ordered capture the bar froze at that same moment: text runs,
   * assets and table ranges with their anchors. Preferred over `selectionText`,
   * which can only re-locate wording and therefore loses images/tables and can
   * pick a different occurrence of the same paragraph.
   */
  readonly capture?: RawCaptureResult
}

let referenceCaptureActionHandler: ((action: ReferenceCaptureAction) => Promise<void>) | undefined

/** Register the handler for a human right-click / floating-button intent. */
export function setReferenceCaptureActionHandler(
  handler: (action: ReferenceCaptureAction) => Promise<void>,
): () => void {
  referenceCaptureActionHandler = handler
  return () => { if (referenceCaptureActionHandler === handler) referenceCaptureActionHandler = undefined }
}

/** Called by the provider when the host reports a human reference action. */
export async function dispatchReferenceCaptureAction(action: ReferenceCaptureAction): Promise<void> {
  if (referenceCaptureActionHandler === undefined) throw new Error('reference capture handler is unavailable')
  await referenceCaptureActionHandler(action)
}

/** One piece of a capture that could not be committed. */
export interface CaptureFailure {
  readonly kind: 'text' | 'image' | 'table' | 'reference'
  readonly reason: string
  /** Anything a caller can show without reading the page again. */
  readonly detail?: Readonly<Record<string, unknown>>
}

/** Result of a capture attempt. `reference` is absent when the group was refused. */
export interface CaptureOutcome {
  readonly reference?: BrowserReference
  readonly failures: readonly CaptureFailure[]
}

/** What the caller wants captured. */
export interface CaptureRequest {
  /** The Host header the capture request reached DSH on; a frozen Web capture never fetches its images from it. */
  readonly dshHost?: string
  readonly sourcePageId?: string
  /** The DSH session that owns the reference. */
  readonly sessionId: string
  /** The browser session holding the page; defaults to `sessionId`. */
  readonly browserSessionId?: string
  readonly origin?: BrowserReferenceOrigin
  readonly entry?: BrowserReferenceEntry
  readonly carrier?: BrowserReferenceCarrier
  /**
   * Commit the parts that succeeded even when some failed. The default is the
   * design's rule: a reference is an ordered whole, so a broken image does not
   * silently become a missing one.
   */
  readonly allowPartial?: boolean
  /** Capture this table even when the selection does not touch it. */
  readonly tableSelector?: string
  /** With no live selection, register this text as an agent excerpt. */
  readonly excerptText?: string
  /**
   * A complete capture the page bar froze while the selection still existed.
   * Used verbatim; the page is only re-read to confirm it is still the same
   * document, so a changed page is reported instead of capturing other text.
   */
  readonly frozenCapture?: RawCaptureResult
  /** Capture a same-origin iframe's selection instead of the top document. */
  readonly frameSelector?: string
  /** Capture THIS image/table/text even when the selection has collapsed. */
  readonly target?: BrowserReferenceTarget
  /** The user's own note, stored with the reference and never hashed. */
  readonly comment?: string
  /**
   * Prove that a downloaded image is the version the page had loaded. Default
   * true; a page that cannot be probed is reported as unverifiable, not as a
   * verified match, but does not by itself invalidate the capture.
   */
  readonly verifyImageVersion?: boolean
  /** Allow a masked visible-region snapshot when no trustworthy source bytes exist. */
  readonly allowVisibleSnapshot?: boolean
}

/** Per-part reveal result. */
export interface RevealPartResult {
  readonly partId: string
  readonly type: 'text' | 'image' | 'table'
  readonly status: 'revealed' | 'ambiguous' | 'missing'
  readonly matches?: number
  /** True when the literal text missed and whitespace-collapsed matching found it. */
  readonly collapsed?: boolean
  readonly note?: string
}

/** How a reveal call ended. */
export interface RevealOutcome {
  readonly referenceId: string
  readonly status: 'revealed' | 'partial' | 'ambiguous' | 'missing' | 'not-found' | 'page-mismatch' | 'session-unavailable' | 'unavailable'
  readonly pageUrl: string
  /** Where the browser is now, when it could be read. */
  readonly currentUrl?: string
  readonly parts: readonly RevealPartResult[]
  readonly note?: string
}

/**
 * The reserved seam for putting a reference into a DSH draft.
 *
 * The host has no plugin-facing draft API today (the composer is package
 * internal), so this plugin captures and stores references and leaves delivery
 * to whoever implements this interface. When a host adapter is registered the
 * same service can deliver; until then `insertIntoDraft` answers honestly that
 * no adapter exists.
 */
export interface BrowserReferenceDraftAdapter {
  insertReference(reference: BrowserReference, options: { readonly sessionId: string; readonly focus?: boolean }): Promise<{ readonly applied: boolean; readonly reason?: string }>
}

/** Tunables; every default is a cap the caller can only tighten. */
export interface BrowserReferenceServiceOptions {
  readonly webSources?: WebReferenceSources
  /** Characters of context on each side of a text anchor. Default 32. */
  readonly context?: number
  /** Longest single text part. Default 20000 characters. */
  readonly maxTextPartLength?: number
  /** Most parts in one reference. Default 64. */
  readonly maxParts?: number
  /** Most cells captured per table. Default 2000. */
  readonly maxTableCells?: number
  /** Page text budget for capture/reveal. Default 2 000 000 characters. */
  readonly maxPageText?: number
  /** Largest image kept. Default 20 MiB. */
  readonly maxImageBytes?: number
  /** Where image bytes live. Default `reference-assets` beside the store. */
  readonly assetDir?: string
  /** Page evaluation budget. Default 20 s. */
  readonly timeoutMs?: number
  readonly sourceSession?: (owner: string, pageId: string) => Promise<string>
  readonly sourceReady?: (owner: string) => Promise<void>
}

/** Every limit after clamping; the caller's values only ever tighten these. */
export interface ResolvedOptions {
  context: number
  maxTextPartLength: number
  maxParts: number
  maxTableCells: number
  maxPageText: number
  maxImageBytes: number
  timeoutMs: number
}


export const DEFAULTS: ResolvedOptions = {
  context: 32,
  maxTextPartLength: MAX_REFERENCE_TEXT,
  maxParts: 64,
  maxTableCells: 2_000,
  maxPageText: 2_000_000,
  maxImageBytes: 20 * 1024 * 1024,
  timeoutMs: 20_000,
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function textOf(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

export function integerOf(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(Math.max(number, min), max)
}

export function booleanOf(value: unknown): boolean {
  return value === true
}

export function numberPathOf(value: unknown): readonly number[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return undefined
  const path: number[] = []
  for (const entry of value) {
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0 || entry > 1_000_000) return undefined
    path.push(entry)
  }
  return path
}

/** Decode a data URL into bytes and its declared MIME type. */
export function decodeDataUrl(url: string): { bytes: Buffer; mime: string } | undefined {
  const match = /^data:([^;,]+)((?:;[^,]*)?),([\s\S]*)$/i.exec(url)
  if (match === null) return undefined
  const mime = match[1].toLowerCase()
  const parameters = match[2].toLowerCase()
  const payload = match[3]
  try {
    const bytes = parameters.includes(';base64')
      ? Buffer.from(payload, 'base64')
      : Buffer.from(decodeURIComponent(payload), 'utf8')
    return bytes.length > 0 ? { bytes, mime } : undefined
  } catch {
    return undefined
  }
}

/** Recognise the bytes rather than trusting a page-declared MIME type. */
export function sniffImageMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes.toString('ascii', 0, 3) === 'GIF') return 'image/gif'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    const brand = bytes.toString('ascii', 8, 12)
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
  }
  const head = bytes.toString('utf8', 0, Math.min(bytes.length, 512)).trimStart().toLowerCase()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml'
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return 'image/x-icon'
  return undefined
}

/** What a stored asset file is, beside the bytes. */
export interface ReferenceAssetMeta {
  readonly assetKey: string
  readonly mime: string
  readonly bytes: number
  readonly sourceUrl: string
  readonly representation: 'source-image' | 'rasterized-image' | 'visible-snapshot'
  readonly savedAt: string
  /** Present when the bytes came from a URL that could be version-checked. */
  readonly versionStatus?: VersionStatus
  /** Present for a visible-region snapshot. */
  readonly visible?: VisibleCaptureMeta
}

/** What a list row or tool answer carries; the full parts stay in the store. */
export interface ReferenceSummary {
  readonly referenceId: string
  readonly title: string
  readonly pageUrl: string
  readonly capturedAt: string
  readonly carrier: BrowserReferenceCarrier
  readonly origin: BrowserReferenceOrigin
  readonly entry: BrowserReferenceEntry
  readonly partCount: number
  readonly parts: readonly { readonly partId: string; readonly type: string; readonly preview: string }[]
}

/**
 * Project one reference into the compact shape a list or a tool answer shows.
 * @param reference - the stored snapshot.
 */
export function summarizeReference(reference: BrowserReference): ReferenceSummary {
  return {
    referenceId: reference.referenceId,
    title: reference.source.title,
    pageUrl: reference.source.pageUrl,
    capturedAt: reference.source.capturedAt,
    carrier: reference.source.carrier,
    origin: reference.provenance.origin,
    entry: reference.provenance.entry,
    partCount: reference.parts.length,
    parts: reference.parts.map(part => {
      if (part.type === 'text') {
        return { partId: part.partId, type: 'text', preview: part.text.replace(/\s+/g, ' ').slice(0, 160) }
      }
      if (part.type === 'image') {
        return { partId: part.partId, type: 'image', preview: part.alt ?? part.caption ?? part.anchor.src ?? '' }
      }
      const shape = `${part.table.rowCount}x${part.table.columnCount}`
      return { partId: part.partId, type: 'table', preview: part.table.caption !== undefined ? `${part.table.caption} (${shape})` : shape }
    }),
  }
}

/** The browser surface the service needs; `BrowserRuntime` satisfies it structurally. */
export interface BrowserRuntimeLike {
  execute(
    session: string,
    request: { readonly script: string; readonly args?: readonly unknown[]; readonly timeoutMs?: number; readonly trustedInternal?: boolean },
    signal?: AbortSignal,
  ): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly exception: string }>
  exists(session: string): boolean
  download(session: string, request: { readonly url: string; readonly savePath: string }, signal?: AbortSignal): Promise<{ readonly path: string }>
}

/**
 * Build the service against the plugin's browser runtime.
 * @param browser - the `ctx.browser` runtime.
 * @param options - optional caps and store overrides.
 */
