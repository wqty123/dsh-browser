import type { BrowserA11yRequest, BrowserA11yResult, BrowserSnapshotElement, BrowserSnapshotRequest, BrowserSnapshotResult } from '../browser/types.ts'
import { withTimeout, handleSendEvaluate, operationCommandOptions, type Tab, type CdpFrameContext } from './provider-core.ts'

/** Cap on content returned by a snapshot fetch to keep the wire bounded. */
const SNAPSHOT_LABEL_MAX = 120

/**
 * Hard cap on per-node `DOM.getBoxModel` probes during one pierced scan: every probe is a
 * CDP round trip, so a shadow host stuffed with hundreds of controls must not multiply the
 * scan cost without bound.
 */
const BOX_MODEL_PROBE_CAP = 60

/** Concurrent `DOM.getBoxModel` probes in flight; serial awaits turn large scans into seconds. */
const BOX_MODEL_PROBE_BATCH = 6

/**
 * Cheap in-page probe deciding whether the expensive pierced `DOM.getDocument` scan is
 * warranted at all. JavaScript cannot see inside closed shadow roots — not even which
 * elements host one — so detection hooks `Element.prototype.attachShadow` once per
 * document, counting every closed root attached from then on. The count is a number, not
 * the host elements: retaining elements would pin detached hosts in memory forever. The
 * hook walks same-origin frames too, since their windows share the scanned document tree
 * but carry their own `Element.prototype`. The first probe in each document still scans
 * once, catching anything attached before the hook landed; later probes skip the
 * full-tree serialization whenever the hook is live and no closed root was ever attached,
 * which is the common case on large pages. Known accepted edge: a closed root injected
 * through `setHTMLUnsafe` (never parse-time declarative markup, which the first scan
 * catches) into a proven-empty document stays invisible until the next navigation. Any
 * doubt fails open toward scanning: skipping must never blind closed-shadow observation.
 * No backticks inside: the script ships inside a TS template literal.
 */
const SHADOW_HOST_PROBE = `(() => {
  try {
    const wins = []
    const walk = (win, depth) => {
      if (depth > 8) return
      wins.push(win)
      try {
        for (let index = 0; index < win.frames.length; index += 1) {
          try {
            const child = win.frames[index]
            if (child && child.Element) walk(child, depth + 1)
          } catch (frameError) {}
        }
      } catch (framesError) {}
    }
    walk(window, 0)
    let count = 0
    for (const win of wins) {
      try {
        if (win.__dshClosedShadowHook !== 1) {
          win.__dshClosedShadowHook = 1
          win.__dshClosedShadowCount = 0
          try {
            const orig = win.Element.prototype.attachShadow
            if (orig && orig.__dshWrapped !== true) {
              const wrapped = function (init) {
                const root = orig.call(this, init)
                if (init && init.mode === 'closed') win.__dshClosedShadowCount += 1
                return root
              }
              wrapped.__dshWrapped = true
              win.Element.prototype.attachShadow = wrapped
              if (win === window) window.__dshClosedShadowHookActive = 1
            }
          } catch (hookError) {}
        }
        if (win === window && win.Element && win.Element.prototype.attachShadow && win.Element.prototype.attachShadow.__dshWrapped === true) window.__dshClosedShadowHookActive = 1
        if (win.__dshClosedShadowCount > 0) count += win.__dshClosedShadowCount
      } catch (winError) {}
    }
    if (count > 0) return 'scan'
    if (window.__dshClosedShadowEmptyScan === 1 && window.__dshClosedShadowHookActive === 1) return 'skip'
    return 'scan'
  } catch (probeError) {
    return 'scan'
  }
})()`

/**
 * Marks a document as proven free of closed shadow roots, so later probes may skip the
 * pierced scan. Gated on the hook being live: without it there is no way to notice roots
 * attached afterwards, and scanning must continue. No backticks inside.
 */
const CLOSED_SHADOW_EMPTY_MARK = `(() => {
  try {
    if (window.__dshClosedShadowHookActive === 1 && window.__dshClosedShadowHosts.length === 0) window.__dshClosedShadowEmptyScan = 1
  } catch (markError) {}
  return true
})()`

/** CDP frame operations the observation merger needs from the provider. */
export interface CdpObservationHost {
  frameContexts(tab: Tab): Promise<readonly CdpFrameContext[]>
  frameOffset(tab: Tab, targetId: string, contexts?: readonly CdpFrameContext[]): Promise<{ x: number; y: number; width: number; height: number; clipX?: number; clipY?: number; clipWidth?: number; clipHeight?: number }>
  attachFrame(tab: Tab, targetId: string): Promise<string>
  sendFrameCommand(tab: Tab, targetId: string, method: string, params?: Record<string, unknown>, options?: import('./provider-types.ts').CommandOptions): Promise<Record<string, unknown>>
}

interface CdpDomNodeWire {
  readonly nodeId?: number
  readonly backendNodeId?: number
  readonly nodeType?: number
  readonly nodeName?: string
  readonly localName?: string
  readonly nodeValue?: string
  readonly attributes?: readonly string[]
  readonly children?: readonly CdpDomNodeWire[]
  readonly shadowRoots?: readonly CdpDomNodeWire[]
  readonly shadowRootType?: string
  readonly contentDocument?: CdpDomNodeWire
}

interface ClosedShadowDomRow {
  readonly backendNodeId: number
  readonly tag: string
  readonly kind: string
  readonly role: string
  readonly label: string
  readonly states: readonly string[]
  readonly depth: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function cdpAttributes(node: CdpDomNodeWire): Map<string, string> {
  const out = new Map<string, string>()
  const attrs = node.attributes ?? []
  for (let index = 0; index + 1 < attrs.length; index += 2) out.set(attrs[index], attrs[index + 1])
  return out
}

function cdpNodeText(node: CdpDomNodeWire, depth = 0): string {
  if (depth > 8) return ''
  const parts: string[] = []
  const visit = (current: CdpDomNodeWire, level: number): void => {
    if (level > 8 || parts.join(' ').length > 120) return
    if (current.nodeType === 3 && typeof current.nodeValue === 'string') parts.push(current.nodeValue)
    for (const child of current.children ?? []) visit(child, level + 1)
  }
  visit(node, depth)
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function cdpElementSemantics(node: CdpDomNodeWire): { kind: string; role: string } | undefined {
  const tag = String(node.localName ?? node.nodeName ?? '').toLowerCase()
  const attrs = cdpAttributes(node)
  const type = (attrs.get('type') ?? '').toLowerCase()
  const roleAttr = (attrs.get('role') ?? '').toLowerCase()
  const editable = attrs.get('contenteditable') === 'true' || attrs.get('contenteditable') === ''
  const interactive = tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button'
    || (tag === 'a' && attrs.has('href')) || roleAttr === 'button' || roleAttr === 'searchbox' || editable
  if (!interactive) return undefined
  const kind = tag === 'input' ? (type === 'checkbox' ? 'checkbox' : (type === 'submit' || type === 'button' ? 'button' : 'input'))
    : tag === 'textarea' ? 'textarea'
    : tag === 'select' ? 'select'
    : tag === 'button' ? 'button'
    : tag === 'a' ? 'link'
    : 'other'
  const role = roleAttr !== '' ? roleAttr
    : tag === 'button' || (tag === 'input' && (type === 'submit' || type === 'button')) ? 'button'
    : tag === 'a' ? 'link'
    : tag === 'select' ? 'combobox'
    : tag === 'input' && type === 'checkbox' ? 'checkbox'
    : tag === 'input' && type === 'radio' ? 'radio'
    : tag === 'input' || tag === 'textarea' || editable ? 'textbox'
    : 'generic'
  return { kind, role }
}

function priorityOrder(row: { readonly observationInView?: boolean; readonly observationNear?: boolean; readonly observationChrome?: boolean }): number {
  if (row.observationInView === true) return row.observationChrome === true ? 1 : 0
  if (row.observationNear === true) return row.observationChrome === true ? 3 : 2
  return row.observationChrome === true ? 5 : 4
}

function renumber<T extends { readonly ref: number }>(rows: readonly T[]): T[] {
  return rows.map((row, index) => ({ ...row, ref: index + 1 }))
}


/**
 * Collect interactive controls inside CLOSED shadow roots through pierced CDP DOM.
 * JavaScript intentionally cannot see those roots, so the backend node id is also the
 * interaction citation: observation stores it in refs and interaction resolves it with
 * `DOM.resolveNode` in the same frame session. Non-CDP carriers fail this helper closed,
 * leaving the existing open-shadow/same-origin observation unchanged.
 */
async function shadowHostsPresent(send: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<boolean> {
  try {
    const answer = await send('Runtime.evaluate', { expression: SHADOW_HOST_PROBE, returnByValue: true })
    return (answer.result as { value?: unknown } | undefined)?.value !== 'skip'
  } catch {
    // A probe failure must not silently blind closed-shadow observation: scan anyway.
    return true
  }
}

export async function closedShadowRows(host: CdpObservationHost, tab: import('./provider-core.ts').Tab, frameTargetId?: string, includeHidden = false): Promise<{ rows: readonly ClosedShadowDomRow[]; truncated: boolean }> {
  const send = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => frameTargetId === undefined
    ? await tab.handle.sendCommand(method, params, { present: false, initialize: false })
    : await host.sendFrameCommand(tab, frameTargetId, method, params, { present: false, initialize: false })
  if (!await shadowHostsPresent(send)) return { rows: [], truncated: false }
  let documentAnswer: Record<string, unknown>
  try {
    documentAnswer = await send('DOM.getDocument', { depth: -1, pierce: true })
  } catch {
    return { rows: [], truncated: false }
  }
  const root = documentAnswer.root as CdpDomNodeWire | undefined
  if (root === undefined) return { rows: [], truncated: false }
  const candidates: Array<{ node: CdpDomNodeWire; depth: number; semantics: { kind: string; role: string } }> = []
  let closedRootCount = 0
  const visit = (node: CdpDomNodeWire, inClosed: boolean, depth: number): void => {
    if (depth > 200) return
    const closedRoot = node.shadowRootType === 'closed'
    if (closedRoot) closedRootCount += 1
    const active = inClosed || closedRoot
    if (active && node.nodeType === 1 && typeof node.backendNodeId === 'number') {
      const semantics = cdpElementSemantics(node)
      if (semantics !== undefined) candidates.push({ node, depth, semantics })
    }
    for (const shadow of node.shadowRoots ?? []) {
      if (shadow.shadowRootType === 'closed') visit(shadow, true, depth + 1)
    }
    for (const child of node.children ?? []) visit(child, active, depth + 1)
    if (node.contentDocument !== undefined) visit(node.contentDocument, inClosed, depth + 1)
  }
  visit(root, false, 0)
  const rows: ClosedShadowDomRow[] = []
  // Box probes are one CDP round trip each: cap the total and run them in small
  // concurrent batches instead of an unbounded serial await chain.
  const probed = candidates.slice(0, BOX_MODEL_PROBE_CAP)
  const probeOne = async (candidate: typeof candidates[number]): Promise<void> => {
    const node = candidate.node
    const attrs = cdpAttributes(node)
    try {
      const answer = await send('DOM.getBoxModel', { backendNodeId: candidate.node.backendNodeId ?? 0 })
      const model = answer.model as { content?: unknown } | undefined
      const content = Array.isArray(model?.content) ? model.content as number[] : []
      if (content.length < 8) return
      const xs = [content[0], content[2], content[4], content[6]].filter(Number.isFinite)
      const ys = [content[1], content[3], content[5], content[7]].filter(Number.isFinite)
      if (xs.length < 4 || ys.length < 4) return
      const x = Math.min(...xs)
      const y = Math.min(...ys)
      const width = Math.max(...xs) - x
      const height = Math.max(...ys) - y
      if (!includeHidden && (width < 4 || height < 4)) return
      const inputType = (attrs.get('type') ?? '').toLowerCase()
      const label = (attrs.get('aria-label') ?? attrs.get('placeholder') ?? cdpNodeText(node) ?? attrs.get('alt') ?? attrs.get('title') ?? attrs.get('name') ?? attrs.get('id') ?? '')
        .replace(/\s+/g, ' ').trim().slice(0, SNAPSHOT_LABEL_MAX)
      if (label === '' && candidate.semantics.kind !== 'link') return
      const states: string[] = []
      states.push(attrs.has('disabled') ? 'disabled' : 'enabled')
      if (inputType === 'checkbox' || inputType === 'radio') states.push(attrs.has('checked') ? 'checked' : 'unchecked')
      if (attrs.has('required')) states.push('required')
      if (attrs.has('readonly')) states.push('readonly')
      rows.push({
        backendNodeId: node.backendNodeId ?? 0,
        tag: String(node.localName ?? node.nodeName ?? '').toLowerCase(),
        kind: candidate.semantics.kind,
        role: candidate.semantics.role,
        label,
        states,
        depth: candidate.depth,
        x,
        y,
        width,
        height,
      })
    } catch {
      // Detached/hidden nodes have no box; one frame process error is handled by the caller.
    }
  }
  for (let index = 0; index < probed.length; index += BOX_MODEL_PROBE_BATCH) {
    await Promise.all(probed.slice(index, index + BOX_MODEL_PROBE_BATCH).map(probeOne))
  }
  if (closedRootCount === 0) await send('Runtime.evaluate', { expression: CLOSED_SHADOW_EMPTY_MARK, returnByValue: true }).catch(() => undefined)
  return { rows, truncated: candidates.length > BOX_MODEL_PROBE_CAP }
}

/** Visible-text approximation inside closed shadow roots, collected through pierced CDP DOM. */
export async function closedShadowText(host: CdpObservationHost, tab: import('./provider-core.ts').Tab, frameTargetId?: string): Promise<string> {
  const send = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => frameTargetId === undefined
    ? await tab.handle.sendCommand(method, params, { present: false, initialize: false })
    : await host.sendFrameCommand(tab, frameTargetId, method, params, { present: false, initialize: false })
  if (!await shadowHostsPresent(send)) return ''
  try {
    const answer = await send('DOM.getDocument', { depth: -1, pierce: true })
    const root = answer.root as CdpDomNodeWire | undefined
    if (root === undefined) return ''
    const parts: string[] = []
    let closedRootCount = 0
    const visit = (node: CdpDomNodeWire, inClosed: boolean): void => {
      const active = inClosed || node.shadowRootType === 'closed'
      if (node.shadowRootType === 'closed') closedRootCount += 1
      if (active && node.nodeType === 3 && typeof node.nodeValue === 'string') {
        const text = node.nodeValue.replace(/\s+/g, ' ').trim()
        if (text !== '') parts.push(text)
      }
      for (const shadow of node.shadowRoots ?? []) if (shadow.shadowRootType === 'closed') visit(shadow, true)
      for (const child of node.children ?? []) visit(child, active)
      if (node.contentDocument !== undefined) visit(node.contentDocument, inClosed)
    }
    visit(root, false)
    if (closedRootCount === 0) await send('Runtime.evaluate', { expression: CLOSED_SHADOW_EMPTY_MARK, returnByValue: true }).catch(() => undefined)
    return parts.join(' ')
  } catch {
    return ''
  }
}

/** Evaluate the same collector script in a flattened OOPIF session, normalizing Runtime.evaluate. */
export async function evaluateFrameCollector(host: CdpObservationHost, tab: import('./provider-core.ts').Tab, frameTargetId: string, script: string, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: true; value: unknown } | { ok: false; exception: string }> {
  const sessionId = await host.attachFrame(tab, frameTargetId)
  return await withTimeout(
    handleSendEvaluate(tab.handle, script, signal, { ...operationCommandOptions(timeoutMs, signal), sessionId }),
    timeoutMs,
    signal,
    `browser: frame observation timed out after ${timeoutMs}ms`,
  ) as { ok: true; value: unknown } | { ok: false; exception: string }
}

async function viewportSize(tab: import('./provider-core.ts').Tab): Promise<{ width: number; height: number }> {
  const result = await handleSendEvaluate(tab.handle, '({width:innerWidth,height:innerHeight})', undefined, { present: false, initialize: false }).catch(() => ({ ok: false as const, exception: 'unavailable' }))
  const value = result.ok ? result.value as { width?: unknown; height?: unknown } : undefined
  return { width: Number(value?.width) || 0, height: Number(value?.height) || 0 }
}

function clipFrameRow<T extends { x: number; y: number; observationWidth?: number; observationHeight?: number; observationInView?: boolean; observationNear?: boolean; observationPosition?: 'above fold' | 'below fold' | 'in viewport' }>(
  row: T,
  frame: { x: number; y: number; width: number; height: number; clipX?: number; clipY?: number; clipWidth?: number; clipHeight?: number },
  viewport: { width: number; height: number },
): T | undefined {
  const width = row.observationWidth ?? 0
  const height = row.observationHeight ?? 0
  const left = row.x - width / 2 + frame.x
  const top = row.y - height / 2 + frame.y
  const boundsX = frame.clipX ?? frame.x
  const boundsY = frame.clipY ?? frame.y
  const boundsWidth = frame.clipWidth ?? frame.width
  const boundsHeight = frame.clipHeight ?? frame.height
  const clippedLeft = Math.max(left, boundsX)
  const clippedTop = Math.max(top, boundsY)
  const clippedRight = Math.min(left + width, boundsX + boundsWidth)
  const clippedBottom = Math.min(top + height, boundsY + boundsHeight)
  const clippedWidth = clippedRight - clippedLeft
  const clippedHeight = clippedBottom - clippedTop
  if (clippedWidth <= 0 || clippedHeight <= 0) return undefined
  const x = clippedLeft + clippedWidth / 2
  const y = clippedTop + clippedHeight / 2
  const inView = clippedLeft < viewport.width && clippedRight > 0 && clippedTop < viewport.height && clippedBottom > 0
  const near = inView || (clippedTop < viewport.height * 2 && clippedBottom > -viewport.height)
  const position = clippedBottom <= 0 ? 'above fold' as const : clippedTop >= viewport.height ? 'below fold' as const : 'in viewport' as const
  return {
    ...row,
    x: Math.round(x),
    y: Math.round(y),
    observationWidth: clippedWidth,
    observationHeight: clippedHeight,
    observationInView: inView,
    observationNear: near,
    observationPosition: position,
  }
}

/**
 * In-viewport/near/fold geometry for a top-document closed-shadow row, mirroring what
 * `clipFrameRow` computes for OOPIF rows: hardcoded `in viewport` answers poisoned both
 * the priority ordering and the `viewportOnly` narrowing.
 */
function rootClosedGeometry(
  row: { x: number; y: number; width: number; height: number },
  viewport: { width: number; height: number },
): { observationInView: boolean; observationNear: boolean; observationPosition: 'above fold' | 'below fold' | 'in viewport' } {
  const left = row.x
  const top = row.y
  const right = row.x + row.width
  const bottom = row.y + row.height
  const inView = left < viewport.width && right > 0 && top < viewport.height && bottom > 0
  const near = inView || (top < viewport.height * 2 && bottom > -viewport.height)
  const position = bottom <= 0 ? 'above fold' as const : top >= viewport.height ? 'below fold' as const : 'in viewport' as const
  return { observationInView: inView, observationNear: near, observationPosition: position }
}

/** Merge a root snapshot, OOPIF collector results and closed-shadow CDP rows into one ref generation. */
export async function mergeSnapshotObservation(
  host: CdpObservationHost,
  tab: import('./provider-core.ts').Tab,
  script: string,
  base: BrowserSnapshotResult,
  request: BrowserSnapshotRequest,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  snapshotCap: number,
): Promise<BrowserSnapshotResult> {
  const viewport = await viewportSize(tab)
  const rows: Array<BrowserSnapshotElement & { observationWidth?: number; observationHeight?: number }> = [...base.elements]
  let truncated = base.truncated
  let frameReadFailed = false
  const contexts = await host.frameContexts(tab)
  for (const context of contexts) {
    try {
      const [offset, result] = await Promise.all([
        host.frameOffset(tab, context.targetId, contexts),
        evaluateFrameCollector(host, tab, context.targetId, script, timeoutMs, signal),
      ])
      if (!result.ok) {
        frameReadFailed = true
        continue
      }
      const child = result.value as BrowserSnapshotResult
      truncated = truncated || child.truncated
      for (const row of child.elements) {
        const framed = clipFrameRow({
          ...row,
          frame: true,
          frameTargetId: context.targetId,
          frameId: context.frameId,
          frameOrigin: context.origin,
        }, offset, viewport)
        if (framed !== undefined && (request.viewportOnly !== true || framed.observationInView === true)) rows.push(framed)
      }
      const closed = await closedShadowRows(host, tab, context.targetId)
      truncated = truncated || closed.truncated
      for (const row of closed.rows) {
        const framed = clipFrameRow({
          ref: 0,
          kind: row.kind,
          label: row.label,
          selector: '',
          x: Math.round(row.x + row.width / 2),
          y: Math.round(row.y + row.height / 2),
          frame: true,
          frameTargetId: context.targetId,
          frameId: context.frameId,
          frameOrigin: context.origin,
          backendNodeId: row.backendNodeId,
          closedShadow: true,
          observationWidth: row.width,
          observationHeight: row.height,
          observationInView: true,
          observationNear: true,
          observationPosition: 'in viewport' as const,
          observationLandmark: 'other',
          observationChrome: false,
        }, offset, viewport)
        if (framed !== undefined && (request.viewportOnly !== true || framed.observationInView === true)) rows.push(framed)
      }
    } catch {
      frameReadFailed = true
    }
  }
  const rootClosed = await closedShadowRows(host, tab)
  truncated = truncated || rootClosed.truncated
  for (const row of rootClosed.rows) {
    const geometry = rootClosedGeometry(row, viewport)
    if (request.viewportOnly === true && !geometry.observationInView) continue
    rows.push({
      ref: 0,
      kind: row.kind,
      label: row.label,
      selector: '',
      x: Math.round(row.x + row.width / 2),
      y: Math.round(row.y + row.height / 2),
      backendNodeId: row.backendNodeId,
      closedShadow: true,
      observationWidth: row.width,
      observationHeight: row.height,
      ...geometry,
      observationLandmark: 'other',
      observationChrome: false,
    })
  }
  const sorted = rows.slice().sort((a, b) => priorityOrder(a) - priorityOrder(b))
  const cap = snapshotCap
  const selected = renumber(sorted.slice(0, cap))
  const mergedTruncated = truncated || sorted.length > cap || frameReadFailed
  return {
    ...base,
    elements: selected,
    truncated: mergedTruncated,
    ...frameReadFailed ? { note: [base.note, 'one or more cross-origin frames could not be read; visible top-level controls remain accurate'].filter(Boolean).join(' ') } : {},
  }
}

/** Merge a root a11y read, OOPIF reads and closed-shadow CDP rows into one numbered tree. */
export async function mergeA11yObservation(
  host: CdpObservationHost,
  tab: import('./provider-core.ts').Tab,
  script: string,
  base: BrowserA11yResult,
  request: BrowserA11yRequest,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BrowserA11yResult> {
  const viewport = await viewportSize(tab)
  const rows: Array<BrowserA11yResult['nodes'][number]> = [...base.nodes]
  let truncated = base.truncated
  let frameReadFailed = false
  const contexts = await host.frameContexts(tab)
  for (const context of contexts) {
    try {
      const [offset, result] = await Promise.all([
        host.frameOffset(tab, context.targetId, contexts),
        evaluateFrameCollector(host, tab, context.targetId, script, timeoutMs, signal),
      ])
      if (!result.ok) {
        frameReadFailed = true
        continue
      }
      const child = result.value as BrowserA11yResult
      truncated = truncated || child.truncated
      for (const row of child.nodes) {
        const framed = clipFrameRow({
          ...row,
          frame: true,
          frameTargetId: context.targetId,
          frameId: context.frameId,
          frameOrigin: context.origin,
        }, offset, viewport)
        if (framed !== undefined && (request.viewportOnly !== true || framed.observationInView === true)) rows.push(framed)
      }
      const closed = await closedShadowRows(host, tab, context.targetId, request.includeHidden === true)
      truncated = truncated || closed.truncated
      for (const row of closed.rows) {
        const framed = clipFrameRow({
          ref: 0,
          role: row.role,
          name: row.label,
          states: row.states,
          depth: row.depth,
          tag: row.tag,
          selector: '',
          x: Math.round(row.x + row.width / 2),
          y: Math.round(row.y + row.height / 2),
          frame: true,
          frameTargetId: context.targetId,
          frameId: context.frameId,
          frameOrigin: context.origin,
          backendNodeId: row.backendNodeId,
          closedShadow: true,
          observationWidth: row.width,
          observationHeight: row.height,
          observationInView: true,
          observationNear: true,
          observationPosition: 'in viewport' as const,
          observationLandmark: 'other',
          observationChrome: false,
        }, offset, viewport)
        if (framed !== undefined && (request.viewportOnly !== true || framed.observationInView === true)) rows.push(framed)
      }
    } catch {
      frameReadFailed = true
    }
  }
  const rootClosed = await closedShadowRows(host, tab, undefined, request.includeHidden === true)
  truncated = truncated || rootClosed.truncated
  for (const row of rootClosed.rows) {
    const geometry = rootClosedGeometry(row, viewport)
    if (request.viewportOnly === true && !geometry.observationInView) continue
    rows.push({
      ref: 0,
      role: row.role,
      name: row.label,
      states: row.states,
      depth: row.depth,
      tag: row.tag,
      selector: '',
      x: Math.round(row.x + row.width / 2),
      y: Math.round(row.y + row.height / 2),
      backendNodeId: row.backendNodeId,
      closedShadow: true,
      observationWidth: row.width,
      observationHeight: row.height,
      ...geometry,
      observationLandmark: 'other',
      observationChrome: false,
    })
  }
  const sorted = rows.slice().sort((a, b) => priorityOrder(a) - priorityOrder(b))
  const cap = Math.max(10, Math.min(5000, Math.floor(request.maxNodes ?? 150)))
  const selected = renumber(sorted.slice(0, cap))
  return {
    ...base,
    count: selected.length,
    nodes: selected,
    truncated: truncated || sorted.length > cap || frameReadFailed,
  }
}
