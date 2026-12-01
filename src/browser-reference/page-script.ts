import { PAGE_LIB } from './page-lib.ts'
/**
 * Page-side scripts for browser references: read the current selection as ordered
 * parts, rebuild the page's visible text map for a text-quote locate, draw a
 * non-interactive highlight, and rasterise one image element when its source
 * cannot be fetched.
 *
 * WHY ONE LIBRARY OF STRINGS
 * Every script travels through the same `execute` path every carrier already
 * has, so no carrier needs a new CDP method. The page half is untrusted: it
 * returns data, never code, and the host validates every field before a
 * reference is stored. Keeping the DOM helpers in one string means capture and
 * reveal agree on what "visible text" means — a map built differently in the two
 * places would make every anchor miss.
 *
 * Capture and reveal share a text map with semantic block/line separators.
 * Text nodes and atomic formulas carry DOM ranges; separators occupy map offsets.
 * Hidden subtrees, script,
 * style, template and the plugin's own highlight overlay are excluded.
 * @module dsh-browser/browser-reference/page-script
 */

import type { ReferenceTextNode } from '../reference-text.ts'

/** Options the capture script accepts as its single argument. */
export interface CaptureScriptOptions {
  /** Characters of context kept on each side of a selected run. */
  readonly context?: number
  /** Text-map character budget; anything past it is reported as truncated. */
  readonly maxChars?: number
  /** Most table cells captured per table. */
  readonly maxCells?: number
  /** Capture this table whole even when it is not part of the selection. */
  readonly tableSelector?: string
  /**
   * Agent excerpt: with no live selection, register the first occurrence of this
   * text instead. Two occurrences make the result ambiguous and are refused.
   */
  readonly excerptText?: string
}

/** One raw reference part as the page produced it, before host validation. */
export interface RawCaptureEvent {
  readonly kind?: string
  readonly exact?: string
  readonly content?: readonly ReferenceTextNode[]
  readonly prefix?: string
  readonly suffix?: string
  readonly src?: string
  readonly currentSrc?: string
  readonly attributeSrc?: string
  readonly alt?: string
  readonly caption?: string
  readonly selector?: string
  readonly path?: readonly number[]
  readonly svg?: boolean
  readonly canvas?: boolean
  /** Canvas pixels captured in the page; validated and hashed host-side. */
  readonly dataUrl?: string
  readonly width?: number
  readonly height?: number
  readonly geometry?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  readonly table?: RawTable
}

/** Raw table snapshot; cell shapes are validated host-side. */
export interface RawTable {
  readonly rowCount?: number
  readonly columnCount?: number
  readonly caption?: string
  readonly completeness?: string
  readonly truncated?: boolean
  readonly cells?: readonly RawCell[]
}

/** Raw cell snapshot, including inline runs. */
export interface RawCell {
  readonly row?: number
  readonly column?: number
  readonly rowSpan?: number
  readonly columnSpan?: number
  readonly role?: string
  readonly text?: string
  readonly content?: readonly ReferenceTextNode[]
  readonly includedAs?: string
  readonly partialText?: boolean
  readonly inlineContent?: readonly RawCellRun[]
}

/** One inline run inside a cell: text, or an image the host will materialise. */
export interface RawCellRun {
  readonly type?: string
  readonly text?: string
  readonly src?: string
  readonly currentSrc?: string
  readonly alt?: string
}

/** Capture result. A refusal is a status, not an exception. */
export interface RawCaptureResult {
  readonly ok: boolean
  readonly reason?: string
  readonly url?: string
  readonly frameUrl?: string
  readonly title?: string
  readonly multipleRanges?: boolean
  readonly truncated?: boolean
  readonly ambiguousExcerpt?: boolean
  readonly events?: readonly RawCaptureEvent[]
}

/** Page text map: what a text-quote locate searches. */
export interface RawPageTextResult {
  readonly ok: boolean
  readonly reason?: string
  readonly url?: string
  readonly title?: string
  readonly text?: string
  readonly truncated?: boolean
}

/** Result of drawing a highlight. */
export interface RawHighlightResult {
  readonly ok: boolean
  readonly reason?: string
  readonly rects?: number
  readonly scrolled?: boolean
}

/** Result of locating one element (image or table) and highlighting it. */
export interface RawElementRevealResult {
  readonly ok: boolean
  readonly status?: string
  readonly reason?: string
  readonly matches?: number
  readonly described?: string
  readonly rects?: number
  readonly scrolled?: boolean
}

/** Result of rasterising one image element in the page. */
export interface RawRasterResult {
  readonly ok: boolean
  readonly reason?: string
  readonly dataUrl?: string
  readonly width?: number
  readonly height?: number
}

/**
 * DOM helpers shared by every script below.
 *
 * No backticks and no `${` inside: the whole block is embedded in a template
 * literal. `String.raw` keeps the regex escapes intact.
 */
function script(body: string): string {
  return `(function (spec) { ${PAGE_LIB} try { ${body} } catch (error) { return JSON.stringify({ ok: false, reason: 'script-error: ' + String(error) }) } })(arguments[0] || {})`
}

/** The capture script: selection (or one table / one excerpt) to ordered parts. */
export function captureScript(): string {
  return script('return JSON.stringify(capture(spec))')
}

/**
 * Show one short sentence inside the page, then let it fade.
 *
 * The bar used to disappear in silence when the host refused a capture (the
 * page had navigated, the selection was lost, the fragment limit was hit), so
 * the click looked like it did nothing. The host calls this with the reason; a
 * missing overlay still gets a plain toast, so the notice survives a re-inject.
 *
 * @param text - one sentence for the reader; bounded here, not by the caller.
 */
export function noticeScript(text: string): string {
  const payload = JSON.stringify(String(text ?? '').slice(0, 200))
  return script([
    `var text = ${payload}`,
    'var id = "__dsh-ref-notice"',
    'var toast = document.getElementById(id)',
    'if (!toast) {',
    '  toast = document.createElement("div")',
    '  toast.id = id',
    '  toast.setAttribute("role", "status")',
    '  toast.style.cssText = "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483646;max-width:min(420px,calc(100vw - 24px));padding:6px 10px;border-radius:8px;background:Canvas;color:CanvasText;border:.5px solid GrayText;font:500 12px/18px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.18)"',
    '  ;(document.body || document.documentElement).appendChild(toast)',
    '}',
    'toast.textContent = text',
    'toast.style.display = "block"',
    'if (toast.__dshHide) clearTimeout(toast.__dshHide)',
    'toast.__dshHide = setTimeout(function () { toast.style.display = "none" }, 4200)',
    'return JSON.stringify({ ok: true })',
  ].join('\n'))
}

/**
 * The SAME capture as a resident page function, so the comment bar can freeze a
 * selection before its own focus destroys it.
 *
 * A text-only freeze cannot survive a rich selection: an image or a table would
 * be reduced to its words, and re-locating by the frozen text afterwards either
 * misses (the page changed) or silently picks another occurrence of the same
 * words. Freezing the complete ordered capture — text runs, assets and table
 * ranges, with their anchors — keeps the source identity attached to what the
 * human actually selected. It returns the raw object, not a JSON string,
 * because the caller hands it back to the host unchanged.
 */
export function captureEntrySource(): string {
  return `(function (spec) { ${PAGE_LIB} try { return capture(spec) } catch (error) { return { ok: false, reason: 'script-error: ' + String(error) } } })`
}

/** Bound for the frozen capture a page hands back; a real table can be large. */
export const MAX_FROZEN_CAPTURE_CHARS = 4_000_000
/**
 * Hard safety bound on a frozen capture's event count. Deliberately ABOVE the
 * service's `maxParts` (64): truncating here would silently drop fragments and
 * turn an honest `too-many-parts` refusal into a reference missing its tail.
 * Only a payload this large is rejected outright.
 */
export const MAX_FROZEN_CAPTURE_EVENTS = 512

/**
 * Validate the frozen capture a page bar reports, field by field.
 *
 * A page is low-trust: the payload is size-bounded and only the fields the
 * service reads are kept. Every part is validated again by the service's own
 * text/image/table checks, so a malformed event is refused there, not trusted
 * here.
 */
export function validateFrozenCapture(value: unknown): RawCaptureResult | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (row.ok !== true) return undefined
  let serialized: string
  try { serialized = JSON.stringify(row) } catch { return undefined }
  if (serialized.length > MAX_FROZEN_CAPTURE_CHARS) return undefined
  const events = Array.isArray(row.events) ? row.events : []
  if (events.length === 0 || events.length > MAX_FROZEN_CAPTURE_EVENTS) return undefined
  return {
    ok: true,
    ...typeof row.url === 'string' && row.url !== '' ? { url: row.url.slice(0, 4_000) } : {},
    ...typeof row.frameUrl === 'string' && row.frameUrl !== '' ? { frameUrl: row.frameUrl.slice(0, 4_000) } : {},
    ...typeof row.title === 'string' ? { title: row.title.slice(0, 500) } : {},
    // Not truncated: the service applies its own part bound and refuses an
    // oversized group as a whole, which is visible to the user.
    events: events as readonly RawCaptureEvent[],
  }
}

/** Read the page's visible text, for a host-side text-quote locate. */
export function pageTextScript(): string {
  return script(`var map = flatTextMap(spec.maxChars, false, spec.legacy)
    return JSON.stringify({ ok: true, url: String(location.href), title: String(document.title || ''), text: map.text, truncated: map.truncated })`)
}

/** Facts needed to decide whether the page is still the one a reference came from. */
export function pageFactsScript(): string {
  return script(`return JSON.stringify({ ok: true, url: String(location.href), title: String(document.title || '') })`)
}

/** Highlight one flat [start, end) range of the page text. */
export function highlightScript(): string {
  return script('return JSON.stringify(highlightText(spec))')
}

export function guestReferenceHandlerScript(): string {
  return `function (operation, spec) { ${PAGE_LIB}
    if (operation === 'text') { var map = flatTextMap(spec.maxChars, false, spec.legacy); return { ok: true, text: map.text } }
    if (operation === 'highlight') return highlightText(spec)
    if (operation === 'element') return revealElement(spec)
    throw new Error('unsupported reference operation')
  }`
}

/** Locate one image or table by its stored anchor, scroll to it and highlight it. */
export function revealElementScript(): string {
  return script('return JSON.stringify(revealElement(spec))')
}

/** Rasterise one image element to a PNG data URL, for images whose bytes cannot be fetched. */
export function rasterizeScript(): string {
  return script('return rasterize(spec).then(function (result) { return JSON.stringify(result) })')
}
