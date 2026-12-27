/**
 * Rendered-text formatting for observation payloads: snapshot listings, a11y trees,
 * diffs and truncation summaries.
 *
 * Verbose positional selectors (`{:scope>body>div:nth-of-type(...)...}`) are internal
 * targeting evidence, not reading material: they stay on the structured rows so
 * `click`/`input` keep working, and the rendered text prints them only when the caller
 * opts in with `selectors: true`. Measured against real pages, inline selectors cost
 * 80-150 characters per row and pushed large observations into artifact spills long
 * before the row budget did.
 * @module dsh-browser/tool-browser/observation-format
 */
import { challengeBanner, type ChallengeReport } from './block-recovery.ts'

export interface SnapshotRow {
  readonly ref: number
  readonly kind: string
  readonly label: string
  readonly x: number
  readonly y: number
  readonly frame?: boolean
  readonly selector?: string
}

/** One landmark-region count of controls a truncated observation left out. */
export interface OmittedRegionRow {
  readonly region: string
  readonly count: number
  readonly position?: string
}

/** Compact truncation tail naming where omitted controls live, so the model knows where to scroll or scope next. */
export function omissionSummary(omittedRegions: readonly OmittedRegionRow[] | undefined): string {
  if (omittedRegions === undefined || omittedRegions.length === 0) return ''
  const parts = omittedRegions.map(entry => `${entry.region} ${entry.count}${entry.position !== undefined && entry.position !== 'in viewport' ? ` ${entry.position}` : ''}`)
  return `omitted: ${parts.join(', ')} — scroll or pass selector to inspect`
}

/**
 * Format a snapshot element list for the model.
 *
 * Coordinates are opt-in. They are only meaningful to a caller that intends to
 * click a pixel position, which means a vision pass; for the far more common case
 * of locating an element by role/label and passing a semantic target, they are the
 * bulkiest and least useful part of every line. Omitting them keeps the listing
 * readable — which is exactly what a model without image input has to work from.
 * @param snapshot - the snapshot payload.
 * @param options - `coords: true` to include each element's viewport position;
 *   `selectors: true` to print each element's positional selector chain.
 */
export function formatSnapshot(snapshot: {
  url: string
  title?: string
  elements: readonly { ref: number; kind: string; label: string; x: number; y: number; frame?: boolean; selector?: string }[]
  truncated?: boolean
  layoutEpoch?: number
  omittedRegions?: readonly OmittedRegionRow[]
  challenge?: ChallengeReport
  blank?: boolean
  note?: string
  canvas?: boolean
}, options: { coords?: boolean; selectors?: boolean } = {}): string {
  const showCoords = options.coords === true
  const showSelectors = options.selectors === true
  const lines = snapshot.elements.map(el => `[${el.ref}] ${el.kind}: ${el.label}${showSelectors && el.selector !== undefined && el.selector !== '' ? ` {${el.selector}}` : ''}${el.frame === true ? ' (iframe)' : ''}${showCoords ? ` (${el.x},${el.y})` : ''}`)
  const header = `URL: ${snapshot.url}${snapshot.title !== undefined ? `\nTitle: ${snapshot.title}` : ''}${snapshot.layoutEpoch !== undefined ? `\nLayout epoch: ${snapshot.layoutEpoch}` : ''}`
  // A blank page, a canvas page and a page with nothing interactive are three different facts; the old
  // wording reported all of them as "no interactive elements found". Each now says what it is and what to do next.
  const inventory = lines.length > 0 ? lines.join('\n') : '(no interactive elements found)'
  const body = snapshot.blank === true
    ? `BLANK PAGE: ${snapshot.note ?? 'nothing has been opened in this browser'}. `
      + 'Do not drive this page — open a URL first (`dsh_browser_open`).'
    : snapshot.canvas === true
      ? `CANVAS PAGE: ${snapshot.note ?? 'this page draws its interface on a canvas'}. `
        + 'The canvas itself needs `dsh_browser_screenshot` and coordinate clicks; any DOM controls outside it remain listed below.\n'
        + inventory
      : inventory
  const omitted = omissionSummary(snapshot.omittedRegions)
  const tail = snapshot.truncated === true ? `\n(snapshot truncated${omitted !== '' ? ` — ${omitted}` : ''})` : ''
  const banner = challengeBanner(snapshot.challenge)
  return `${header}\n\n${body}${tail}${banner}`
}

function snapshotIdentity(rows: readonly SnapshotRow[]): Map<string, SnapshotRow> {
  const seen = new Map<string, number>()
  const keyed = new Map<string, SnapshotRow>()
  for (const row of rows) {
    const base = row.selector !== undefined && row.selector !== ''
      ? `selector\0${row.selector}\0${row.frame === true ? 'frame' : 'top'}`
      : `label\0${row.kind}\0${row.label}\0${row.frame === true ? 'frame' : 'top'}`
    const occurrence = (seen.get(base) ?? 0) + 1
    seen.set(base, occurrence)
    keyed.set(`${base}\0${occurrence}`, row)
  }
  return keyed
}

function snapshotRowLine(row: SnapshotRow, prefix: string, coords = false, selectors = false): string {
  return `${prefix} [${row.ref}] ${row.kind}: ${row.label}${selectors && row.selector !== undefined && row.selector !== '' ? ` {${row.selector}}` : ''}${row.frame === true ? ' (iframe)' : ''}${coords ? ` (${row.x},${row.y})` : ''}`
}

/**
 * Compact delta between two projected snapshots. Element refs remain fresh in `added`/`changed`;
 * removed rows keep their old labels only because their refs no longer address anything.
 */
export function snapshotDiffReport(previous: { url: string; title?: string; elements: readonly SnapshotRow[] }, current: { url: string; title?: string; elements: readonly SnapshotRow[] }, options: { coords?: boolean; selectors?: boolean } = {}): string {
  const showSelectors = options.selectors === true
  const before = snapshotIdentity(previous.elements)
  const after = snapshotIdentity(current.elements)
  const added: SnapshotRow[] = []
  const removed: SnapshotRow[] = []
  const changed: Array<{ before: SnapshotRow; after: SnapshotRow }> = []
  for (const [key, row] of after) {
    const old = before.get(key)
    if (old === undefined) added.push(row)
    else if (old.kind !== row.kind || old.label !== row.label || old.frame !== row.frame || (options.coords === true && (old.x !== row.x || old.y !== row.y))) changed.push({ before: old, after: row })
  }
  for (const [key, row] of before) if (!after.has(key)) removed.push(row)
  const lines = [`URL: ${current.url}${current.title !== undefined ? `\nTitle: ${current.title}` : ''}`]
  if (previous.url !== current.url) lines.push(`navigated: ${previous.url} -> ${current.url}`)
  const semanticChanged = changed.filter(({ before, after }) => before.kind !== after.kind || before.label !== after.label || before.frame !== after.frame)
  const movedOnly = changed.filter(pair => !semanticChanged.includes(pair))
  const changeLines = [
    ...added.map(row => snapshotRowLine(row, '+', options.coords === true, showSelectors)),
    ...removed.map(row => `- ${row.kind}: ${row.label}${showSelectors && row.selector !== undefined && row.selector !== '' ? ` {${row.selector}}` : ''}${row.frame === true ? ' (iframe)' : ''}`),
    ...semanticChanged.map(({ before, after }) => `${snapshotRowLine(after, '~', options.coords === true, showSelectors)} (was ${before.kind}: ${before.label}${options.coords === true ? ` at ${before.x},${before.y}` : ''})`),
    ...movedOnly.map(({ before, after }) => `${snapshotRowLine(after, '~', true, showSelectors)} (moved from ${before.x},${before.y})`),
  ]
  const limit = 60
  lines.push('', changeLines.length === 0 ? '(no interactive element changes)' : changeLines.slice(0, limit).join('\n'))
  if (changeLines.length > limit) lines.push(`(diff truncated: ${changeLines.length - limit} more changes; use a full snapshot before relying on omitted rows)`)
  return lines.join('\n')
}

/** Format a flattened accessibility tree for the model; `selectors: true` opts into positional selector chains. */
export function formatA11y(value: { url: string; title?: string; truncated?: boolean; omittedRegions?: readonly OmittedRegionRow[]; nodes: readonly { ref: number; role: string; name: string; value?: string | null; states: string[]; depth: number; tag: string; x: number; y: number; frame?: boolean; selector?: string }[] }, options: { coords?: boolean; selectors?: boolean } = {}): string {
  const showCoords = options.coords === true
  const showSelectors = options.selectors === true
  const lines = value.nodes.map(n => {
    const valuePart = n.value !== undefined && n.value !== null ? ` value="${String(n.value).slice(0, 60)}"` : ''
    const indent = ' '.repeat(Math.max(0, Math.min(8, Number(n.depth) || 0)))
    const coordsPart = showCoords ? ` (${n.x},${n.y})` : ''
    const notableStates = Array.isArray(n.states) ? n.states.filter(state => state !== 'enabled') : []
    const statePart = notableStates.length > 0 ? ` states=[${notableStates.join(',')}]` : ''
    const selectorPart = showSelectors && typeof n.selector === 'string' && n.selector !== '' ? ` {${n.selector}}` : ''
    return `${indent}[${n.ref}] ${n.role} "${n.name}"${valuePart}${coordsPart}${statePart}${selectorPart}${n.frame === true ? ' (iframe)' : ''}`
  })
  const header = `URL: ${value.url}${value.title !== undefined ? `\nTitle: ${value.title}` : ''}`
  const omitted = omissionSummary(value.omittedRegions)
  const tail = value.truncated === true ? `\n(truncated${omitted !== '' ? ` — ${omitted}` : ''})` : ''
  return `${header}\n\n${lines.length > 0 ? lines.join('\n') : '(no accessible interactive nodes)'}${tail}`
}
