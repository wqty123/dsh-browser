/**
 * Screenshot annotations (an element or a viewport region) reuse the reference store's
 * immutable record and the existing composer delivery queue. Kept beside the service so
 * the large reference-service module stays under the repository line budget.
 */
import { randomUUID } from 'node:crypto'
import { referenceOwnerKey } from '../reference-owner.ts'
import { decodeDataUrl, isRecord, messageOf, textOf } from './service-contracts.ts'
import type { CaptureOutcome, MaterializedAsset, ReferenceHost, ResolvedOptions } from './service-contracts.ts'
import { manifestHashOf, type ReferenceStore } from './store.ts'
import { MAX_REFERENCE_COMMENT } from './entry.ts'
import { annotationFactsScript, clipFromFacts, rectOf, validateVisibleFacts } from './visible.ts'
import type { ScreenshotFacts, VisibleCaptureMeta, VisibleCaptureResult, VisibleRect } from './visible.ts'
import type { BrowserReference, BrowserReferenceCarrier, BrowserReferenceEntry, ImageReferencePart } from './types.ts'
import type { VersionStatus } from './visible.ts'

/** Request for a screenshot annotation: a viewport region or one selected element. */
export interface AnnotationCaptureRequest {
  readonly sessionId: string
  readonly browserSessionId?: string
  readonly carrier?: BrowserReferenceCarrier
  readonly entry?: BrowserReferenceEntry
  readonly comment?: string
  readonly selector?: string
  readonly ref?: string
  /** Viewport client rectangle in CSS pixels; the screenshot clips it to what is visible. */
  readonly rect?: VisibleRect
}

/** The narrow private surface the reference service lends to this operation. */
export interface AnnotationCaptureDeps {
  readonly host: ReferenceHost
  readonly options: Pick<ResolvedOptions, 'maxImageBytes'>
  readonly store: ReferenceStore
  readonly run: <T>(sessionId: string, script: string, args: readonly unknown[], signal?: AbortSignal) => Promise<T>
  readonly saveAsset: (
    bytes: Buffer, sourceUrl: string, representation: 'visible-snapshot',
    extra: { readonly versionStatus?: VersionStatus; readonly visible?: VisibleCaptureMeta },
  ) => MaterializedAsset | undefined
}

/** Capture a region/element screenshot into the reference store and return the draft-ready reference. */
export async function captureAnnotation(deps: AnnotationCaptureDeps, request: AnnotationCaptureRequest, signal?: AbortSignal): Promise<CaptureOutcome> {
  const sessionId = referenceOwnerKey(request.sessionId)
  if (sessionId === '') return { failures: [{ kind: 'reference', reason: 'session-id-required' }] }
  const browserSessionId = (request.browserSessionId ?? request.sessionId).trim()
  if (browserSessionId === '') return { failures: [{ kind: 'reference', reason: 'browser-session-id-required' }] }
  if (!deps.host.exists(browserSessionId)) return { failures: [{ kind: 'reference', reason: 'session-unavailable' }] }
  const captureVisible = deps.host.captureVisible
  if (captureVisible === undefined) return { failures: [{ kind: 'reference', reason: 'visible-capture-unavailable' }] }
  const selector = textOf(request.selector, 2000).trim()
  const rect = request.rect === undefined ? undefined : rectOf(request.rect)
  if (request.rect !== undefined && rect === undefined) return { failures: [{ kind: 'reference', reason: 'invalid-region' }] }
  if (selector === '' && rect === undefined) return { failures: [{ kind: 'reference', reason: 'annotation-target-required' }] }
  let facts: ScreenshotFacts | undefined
  try {
    const raw = await deps.run<unknown>(browserSessionId, annotationFactsScript(selector === '' ? undefined : selector, rect), [], signal)
    facts = validateVisibleFacts(raw)
    if (facts === undefined) {
      const reason = isRecord(raw) ? textOf(raw.reason, 100) : ''
      return { failures: [{ kind: 'reference', reason: selector === '' ? 'invalid-region' : `selector-not-visible${reason === '' ? '' : `: ${reason}`}` }] }
    }
  } catch (error) {
    return { failures: [{ kind: 'reference', reason: `capture-failed: ${messageOf(error)}` }] }
  }
  const planned = clipFromFacts(facts)
  if (planned === undefined) return { failures: [{ kind: 'reference', reason: 'region-outside-viewport' }] }
  let shot: VisibleCaptureResult
  try {
    shot = await captureVisible.call(deps.host, browserSessionId, planned.clip, signal)
  } catch (error) {
    return { failures: [{ kind: 'reference', reason: `capture-failed: ${messageOf(error)}` }] }
  }
  const decoded = decodeDataUrl(shot.dataUrl)
  if (decoded === undefined || decoded.bytes.length === 0 || decoded.bytes.length > deps.options.maxImageBytes) {
    return { failures: [{ kind: 'reference', reason: 'image-unreadable' }] }
  }
  const saved = deps.saveAsset(decoded.bytes, '', 'visible-snapshot', { visible: planned.meta })
  if (saved === undefined) return { failures: [{ kind: 'reference', reason: 'image-unreadable' }] }
  const comment = textOf(request.comment, MAX_REFERENCE_COMMENT).trim()
  const region = facts.rects[0] ?? rect
  const ref = textOf(request.ref, 200).trim()
  const geometry = region === undefined ? undefined : { x: Math.round(region.x), y: Math.round(region.y), w: Math.round(region.width), h: Math.round(region.height) }
  const part: ImageReferencePart = {
    partId: 'p1',
    type: 'image',
    assetKey: saved.assetKey,
    representation: 'visible-snapshot',
    ...facts.title === '' ? {} : { alt: facts.title },
    ...selector === '' ? {} : { caption: selector.slice(0, 300) },
    anchor: {
      ...selector === '' ? {} : { selector },
      ...geometry === undefined ? {} : { geometry },
      visible: planned.meta,
    },
  }
  const referenceId = deps.host.newId?.() ?? randomUUID()
  const withoutHash = {
    version: 1 as const,
    provider: 'dsh-browser' as const,
    referenceId,
    owner: { sessionId, browserSessionId },
    provenance: { origin: 'agent-excerpt' as const, entry: request.entry ?? 'agent-tool' },
    source: {
      pageUrl: textOf(facts.url, 4000),
      title: textOf(facts.title, 500),
      capturedAt: (deps.host.now?.() ?? new Date()).toISOString(),
      carrier: request.carrier ?? 'bundled',
    },
    parts: [part],
    ...comment !== '' ? { comment } : {},
    annotation: {
      ...selector === '' ? {} : { selector },
      ...ref === '' ? {} : { ref },
      ...region === undefined ? {} : { rect: { x: region.x, y: region.y, width: region.width, height: region.height } },
      ...comment === '' ? {} : { note: comment },
    },
  }
  const reference: BrowserReference = { ...withoutHash, manifestHash: manifestHashOf(withoutHash) }
  try {
    deps.store.append(reference)
  } catch (error) {
    return { failures: [{ kind: 'reference', reason: `store-refused: ${messageOf(error)}` }] }
  }
  return { reference, failures: [] }
}
