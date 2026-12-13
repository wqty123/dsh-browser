import type { BrowserA11yRequest, BrowserA11yResult, BrowserSnapshotElement, BrowserSnapshotRequest, BrowserSnapshotResult } from '../browser/types.ts'
import { withTimeout, handleSendEvaluate, operationCommandOptions, type Tab, type CdpFrameContext } from './provider-core.ts'

/** Cap on content returned by a snapshot fetch to keep the wire bounded. */
const SNAPSHOT_LABEL_MAX = 120

/** CDP frame operations the observation merger needs from the provider. */
export interface CdpObservationHost {
  frameContexts(tab: Tab): Promise<readonly CdpFrameContext[]>
  frameOffset(tab: Tab, targetId: string): Promise<{ x: number; y: number; width: number; height: number; clipX?: number; clipY?: number; clipWidth?: number; clipHeight?: number }>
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
export async function closedShadowRows(host: CdpObservationHost, tab: import('./provider-core.ts').Tab, frameTargetId?: string, includeHidden = false): Promise<readonly ClosedShadowDomRow[]> {
  const send = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => frameTargetId === undefined
    ? await tab.handle.sendCommand(method, params, { present: false, initialize: false })
    : await host.sendFrameCommand(tab, frameTargetId, method, params, { present: false, initialize: false })
  let documentAnswer: Record<string, unknown>
  try {
    documentAnswer = await send('DOM.getDocument', { depth: -1, pierce: true })
  } catch {
    return []
  }
  const root = documentAnswer.root as CdpDomNodeWire | undefined
  if (root === undefined) return []
  const candidates: Array<{ node: CdpDomNodeWire; depth: number; semantics: { kind: string; role: string } }> = []
  const visit = (node: CdpDomNodeWire, inClosed: boolean, depth: number): void => {
    if (depth > 200) return
    const closedRoot = node.shadowRootType === 'closed'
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
  for (const candidate of candidates) {
    const node = candidate.node
    const attrs = cdpAttributes(node)
    try {
      const answer = await send('DOM.getBoxModel', { backendNodeId: candidate.node.backendNodeId ?? 0 })
      const model = answer.model as { content?: unknown } | undefined
      const content = Array.isArray(model?.content) ? model.content as number[] : []
      if (content.length < 8) continue
      const xs = [content[0], content[2], content[4], content[6]].filter(Number.isFinite)
      const ys = [content[1], content[3], content[5], content[7]].filter(Number.isFinite)
      if (xs.length < 4 || ys.length < 4) continue
      const x = Math.min(...xs)
      const y = Math.min(...ys)
      const width = Math.max(...xs) - x
      const height = Math.max(...ys) - y
      if (!includeHidden && (width < 4 || height < 4)) continue
      const inputType = (attrs.get('type') ?? '').toLowerCase()
      const label = (attrs.get('aria-label') ?? attrs.get('placeholder') ?? cdpNodeText(node) ?? attrs.get('alt') ?? attrs.get('title') ?? attrs.get('name') ?? attrs.get('id') ?? '')
        .replace(/\s+/g, ' ').trim().slice(0, SNAPSHOT_LABEL_MAX)
      if (label === '' && candidate.semantics.kind !== 'link') continue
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
  return rows
}

/** Visible-text approximation inside closed shadow roots, collected through pierced CDP DOM. */
export async function closedShadowText(host: CdpObservationHost, tab: import('./provider-core.ts').Tab, frameTargetId?: string): Promise<string> {
  const send = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => frameTargetId === undefined
    ? await tab.handle.sendCommand(method, params, { present: false, initialize: false })
    : await host.sendFrameCommand(tab, frameTargetId, method, params, { present: false, initialize: false })
  try {
    const answer = await send('DOM.getDocument', { depth: -1, pierce: true })
    const root = answer.root as CdpDomNodeWire | undefined
    if (root === undefined) return ''
    const parts: string[] = []
    const visit = (node: CdpDomNodeWire, inClosed: boolean): void => {
      const active = inClosed || node.shadowRootType === 'closed'
      if (active && node.nodeType === 3 && typeof node.nodeValue === 'string') {
        const text = node.nodeValue.replace(/\s+/g, ' ').trim()
        if (text !== '') parts.push(text)
      }
      for (const shadow of node.shadowRoots ?? []) if (shadow.shadowRootType === 'closed') visit(shadow, true)
      for (const child of node.children ?? []) visit(child, active)
      if (node.contentDocument !== undefined) visit(node.contentDocument, inClosed)
    }
    visit(root, false)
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
        host.frameOffset(tab, context.targetId),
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
      for (const row of closed) {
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
  for (const row of rootClosed) {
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
      observationInView: row.x < viewport.width && row.x + row.width > 0 && row.y < viewport.height && row.y + row.height > 0,
      observationNear: true,
      observationPosition: 'in viewport',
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
        host.frameOffset(tab, context.targetId),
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
      for (const row of closed) {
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
  for (const row of rootClosed) {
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
      observationInView: row.x < viewport.width && row.x + row.width > 0 && row.y < viewport.height && row.y + row.height > 0,
      observationNear: true,
      observationPosition: 'in viewport',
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
