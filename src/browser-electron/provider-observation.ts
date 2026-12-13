import { DEFAULT_OPERATION_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
import type { BrowserA11yRequest, BrowserA11yResult, BrowserChallenge, BrowserSessionId, BrowserSnapshotElement, BrowserSnapshotRequest, BrowserSnapshotResult, BrowserWaitCondition, BrowserWaitRequest, BrowserWaitResult } from '../browser/types.ts'
import { BrowserError } from '../browser/types.ts'
import { DEEP_DOM_SOURCE } from '../browser/deep-dom.ts'
import { OBSERVATION_PRIORITY_SOURCE, OBSERVATION_SCAN_BUDGET_MS, OBSERVATION_SCAN_MAX_CANDIDATES } from '../browser/observation-priority.ts'
import { challengeDetectSource } from '../browser/anti-bot.ts'
import { PROVIDER_TIMEOUTS, TARGET_SCRIPT_GRACE_MS, delay, pagePollSlice, withTimeout, handleSendEvaluate, operationCommandOptions } from './provider-core.ts'
import { ProviderNavigation } from './provider-navigation.ts'

/** Page-context block / human-verification detection; the classifier lives in `browser/anti-bot.ts`. */
const CHALLENGE_DETECT_EXPRESSION = challengeDetectSource()

/** Cap on content returned by a snapshot fetch to keep the wire bounded. */
const SNAPSHOT_LABEL_MAX = 120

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

export abstract class ProviderObservation extends ProviderNavigation {
  /**
   * Collect interactive controls inside CLOSED shadow roots through pierced CDP DOM.
   * JavaScript intentionally cannot see those roots, so the backend node id is also the
   * interaction citation: observation stores it in refs and interaction resolves it with
   * `DOM.resolveNode` in the same frame session. Non-CDP carriers fail this helper closed,
   * leaving the existing open-shadow/same-origin observation unchanged.
   */
  private async closedShadowRows(tab: import('./provider-core.ts').Tab, frameTargetId?: string, includeHidden = false): Promise<readonly ClosedShadowDomRow[]> {
    const send = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => frameTargetId === undefined
      ? await tab.handle.sendCommand(method, params, { present: false, initialize: false })
      : await this.sendCdpFrameCommand(tab, frameTargetId, method, params, { present: false, initialize: false })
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
  protected async closedShadowText(tab: import('./provider-core.ts').Tab, frameTargetId?: string): Promise<string> {
    const send = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => frameTargetId === undefined
      ? await tab.handle.sendCommand(method, params, { present: false, initialize: false })
      : await this.sendCdpFrameCommand(tab, frameTargetId, method, params, { present: false, initialize: false })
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
  protected async evaluateFrameCollector(tab: import('./provider-core.ts').Tab, frameTargetId: string, script: string, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: true; value: unknown } | { ok: false; exception: string }> {
    const sessionId = await this.attachCdpFrame(tab, frameTargetId)
    return await withTimeout(
      handleSendEvaluate(tab.handle, script, signal, { ...operationCommandOptions(timeoutMs, signal), sessionId }),
      timeoutMs,
      signal,
      `browser: frame observation timed out after ${timeoutMs}ms`,
    ) as { ok: true; value: unknown } | { ok: false; exception: string }
  }

  private async viewportSize(tab: import('./provider-core.ts').Tab): Promise<{ width: number; height: number }> {
    const result = await handleSendEvaluate(tab.handle, '({width:innerWidth,height:innerHeight})', undefined, { present: false, initialize: false }).catch(() => ({ ok: false as const, exception: 'unavailable' }))
    const value = result.ok ? result.value as { width?: unknown; height?: unknown } : undefined
    return { width: Number(value?.width) || 0, height: Number(value?.height) || 0 }
  }

  private clipFrameRow<T extends { x: number; y: number; observationWidth?: number; observationHeight?: number; observationInView?: boolean; observationNear?: boolean; observationPosition?: 'above fold' | 'below fold' | 'in viewport' }>(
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
  private async mergeSnapshotObservation(
    tab: import('./provider-core.ts').Tab,
    script: string,
    base: BrowserSnapshotResult,
    request: BrowserSnapshotRequest,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BrowserSnapshotResult> {
    const viewport = await this.viewportSize(tab)
    const rows: Array<BrowserSnapshotElement & { observationWidth?: number; observationHeight?: number }> = [...base.elements]
    let truncated = base.truncated
    let frameReadFailed = false
    const contexts = await this.cdpFrameContexts(tab)
    for (const context of contexts) {
      try {
        const [offset, result] = await Promise.all([
          this.cdpFrameOffset(tab, context.targetId),
          this.evaluateFrameCollector(tab, context.targetId, script, timeoutMs, signal),
        ])
        if (!result.ok) {
          frameReadFailed = true
          continue
        }
        const child = result.value as BrowserSnapshotResult
        truncated = truncated || child.truncated
        for (const row of child.elements) {
          const framed = this.clipFrameRow({
            ...row,
            frame: true,
            frameTargetId: context.targetId,
            frameId: context.frameId,
            frameOrigin: context.origin,
          }, offset, viewport)
          if (framed !== undefined && (request.viewportOnly !== true || framed.observationInView === true)) rows.push(framed)
        }
        const closed = await this.closedShadowRows(tab, context.targetId)
        for (const row of closed) {
          const framed = this.clipFrameRow({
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
    const rootClosed = await this.closedShadowRows(tab)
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
    const cap = this.snapshotMaxElements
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
  private async mergeA11yObservation(
    tab: import('./provider-core.ts').Tab,
    script: string,
    base: BrowserA11yResult,
    request: BrowserA11yRequest,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BrowserA11yResult> {
    const viewport = await this.viewportSize(tab)
    const rows: Array<BrowserA11yResult['nodes'][number]> = [...base.nodes]
    let truncated = base.truncated
    let frameReadFailed = false
    const contexts = await this.cdpFrameContexts(tab)
    for (const context of contexts) {
      try {
        const [offset, result] = await Promise.all([
          this.cdpFrameOffset(tab, context.targetId),
          this.evaluateFrameCollector(tab, context.targetId, script, timeoutMs, signal),
        ])
        if (!result.ok) {
          frameReadFailed = true
          continue
        }
        const child = result.value as BrowserA11yResult
        truncated = truncated || child.truncated
        for (const row of child.nodes) {
          const framed = this.clipFrameRow({
            ...row,
            frame: true,
            frameTargetId: context.targetId,
            frameId: context.frameId,
            frameOrigin: context.origin,
          }, offset, viewport)
          if (framed !== undefined && (request.viewportOnly !== true || framed.observationInView === true)) rows.push(framed)
        }
        const closed = await this.closedShadowRows(tab, context.targetId, request.includeHidden === true)
        for (const row of closed) {
          const framed = this.clipFrameRow({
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
    const rootClosed = await this.closedShadowRows(tab, undefined, request.includeHidden === true)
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

  /**
   * Poll until the active tab satisfies text, URL, selector or fixed-time conditions.
   * Returns a verdict instead of throwing on timeout — the caller (model) decides what
   * a miss means. Polling evaluates in the CURRENT document, so after a navigation the
   * old document may briefly answer; pass the expected `url` to disambiguate.
   */
  protected async waitForOperation(session: BrowserSessionId, request: BrowserWaitRequest, signal?: AbortSignal): Promise<BrowserWaitResult> {
    const tab = this.activeTab(this.session(session))
    signal?.throwIfAborted()
    const timeoutMs = request.timeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS
    const startedAt = Date.now()
    const deadline = startedAt + timeoutMs
    const url = request.url ?? ''
    const selector = request.selector ?? ''
    const text = request.text ?? ''
    const textGone = request.textGone ?? ''
    const timeMs = request.timeMs ?? 0
    const hasTime = request.timeMs !== undefined
    const match = request.match ?? 'all'
    const hasCondition = url !== '' || selector !== '' || text !== '' || textGone !== '' || hasTime
    const checkLoaded = request.loaded ?? !hasCondition
    const expression = `(() => {${DEEP_DOM_SOURCE}
      const wantUrl = ${JSON.stringify(url)}
      const wantSelector = ${JSON.stringify(selector)}
      const wantText = ${JSON.stringify(text)}
      const wantGone = ${JSON.stringify(textGone)}
      const inDoc = (_doc, sel) => { try { return __dshQuery(sel) !== null } catch { return false } }
      const href = location.href
      // Exact match wins; otherwise prefix-match within the SAME origin only,
      // so wantUrl "https://a.com" never matches a cross-origin page whose
      // host merely starts with the same characters ("https://a.com.evil.com").
      let urlOk = wantUrl === '' || href === wantUrl
      if (!urlOk && wantUrl !== '') {
        try {
          const want = new URL(wantUrl)
          const got = new URL(href)
          urlOk = want.origin === got.origin && href.startsWith(wantUrl)
        } catch { urlOk = false }
      }
      const visibleText = (wantText === '' && wantGone === '') ? '' : (() => {
        const parts = []
        const visit = (doc) => {
          if (doc.body) parts.push(String(doc.body.innerText || ''))
          for (const frame of doc.querySelectorAll('iframe,frame')) {
            try { if (frame.contentDocument) visit(frame.contentDocument) } catch { /* cross-origin */ }
          }
        }
        visit(document)
        return parts.join('\\n')
      })()
      const loadedOk = document.readyState === 'complete' || document.readyState === 'interactive'
      const foundOk = wantSelector === '' || inDoc(document, wantSelector)
      const textPresent = wantText === '' ? false : visibleText.indexOf(wantText) !== -1
      const gonePresent = wantGone === '' ? false : visibleText.indexOf(wantGone) !== -1
      return { urlOk, loadedOk, foundOk, textPresent, gonePresent, href, readyState: document.readyState }
    })()`

    const positive = (kind: 'text' | 'textGone' | 'url' | 'selector' | 'time' | 'load', expected: string): string => {
      if (kind === 'text') return `text "${expected}" appeared`
      if (kind === 'textGone') return `text "${expected}" disappeared`
      if (kind === 'url') return `url matched "${expected}"`
      if (kind === 'selector') return `selector "${expected}" matched`
      if (kind === 'time') return `${expected} passed`
      return 'page load completed'
    }
    const negative = (kind: 'text' | 'textGone' | 'url' | 'selector' | 'time' | 'load', expected: string, actual?: string): string => {
      const suffix = actual === undefined || actual === '' ? '' : ` (actual: ${actual})`
      if (kind === 'text') return `text "${expected}" did not appear`
      if (kind === 'textGone') return `text "${expected}" did not disappear`
      if (kind === 'url') return `url did not match "${expected}"${suffix}`
      if (kind === 'selector') return `selector "${expected}" was not found`
      if (kind === 'time') return `${expected} had not passed${suffix}`
      return `page load did not complete${suffix}`
    }

    let firstPoll = true
    for (;;) {
      const result = await withTimeout(
        handleSendEvaluate(tab.handle, expression),
        Math.min(PROVIDER_TIMEOUTS.interaction, Math.max(250, deadline - Date.now())),
        signal,
        'browser: wait poll timed out',
        timedOut => { this.interrupt(tab.handle, timedOut) },
      )
      if (!result.ok) {
        throw new BrowserError(`browser: wait failed: ${result.exception}`, 'BROWSER_WAIT_FAILED')
      }
      const state = result.value as { urlOk: boolean; loadedOk: boolean; foundOk: boolean; textPresent: boolean; gonePresent: boolean; href: string; readyState: string }
      const elapsedMs = Date.now() - startedAt
      const loadedOk = !checkLoaded || state.loadedOk === true
      const conditions: BrowserWaitCondition[] = []
      if (checkLoaded) conditions.push({ kind: 'load', expected: 'interactive or complete', satisfied: loadedOk, actual: state.readyState })
      if (url !== '') conditions.push({ kind: 'url', expected: url, satisfied: state.urlOk === true, actual: state.href })
      if (selector !== '') conditions.push({ kind: 'selector', expected: selector, satisfied: state.foundOk === true, actual: state.foundOk === true ? 'found' : 'not found' })
      if (text !== '') conditions.push({ kind: 'text', expected: text, satisfied: state.textPresent === true, actual: state.textPresent === true ? 'present' : 'absent' })
      if (textGone !== '') conditions.push({ kind: 'textGone', expected: textGone, satisfied: state.gonePresent !== true, actual: state.gonePresent === true ? 'present' : 'absent' })
      if (hasTime) conditions.push({ kind: 'time', expected: `${timeMs}ms`, satisfied: elapsedMs >= timeMs, actual: `${elapsedMs}ms` })

      const dynamic = conditions.filter(condition => condition.kind !== 'load')
      const byKind = (kind: 'text' | 'textGone' | 'url' | 'selector' | 'time') => dynamic.find(condition => condition.kind === kind)?.satisfied === true
      const requirements: boolean[] = []
      if (text !== '' && textGone !== '') requirements.push(byKind('text') || byKind('textGone'))
      else {
        if (text !== '') requirements.push(byKind('text'))
        if (textGone !== '') requirements.push(byKind('textGone'))
      }
      if (url !== '') requirements.push(byKind('url'))
      if (selector !== '') requirements.push(byKind('selector'))
      if (hasTime) requirements.push(byKind('time'))
      const dynamicReady = requirements.length === 0
        ? true
        : match === 'any'
          ? requirements.some(Boolean)
          : requirements.every(Boolean)
      const ready = loadedOk && dynamicReady
      const textPairSatisfied = text !== '' && textGone !== '' && (byKind('text') || byKind('textGone'))
      const satisfied = conditions.filter(condition => condition.satisfied).map(condition => positive(condition.kind, condition.expected))
      const missing = conditions.filter(condition => {
        if (condition.satisfied) return false
        if (textPairSatisfied && (condition.kind === 'text' || condition.kind === 'textGone')) return false
        return true
      }).map(condition => negative(condition.kind, condition.expected, condition.actual))
      const evidence = { satisfied, missing, conditions }
      const expired = Date.now() >= deadline
      // A zero-budget wait is its first immediate check; with any positive budget the deadline
      // wins over a late poll, so fixed time beyond timeoutMs cannot report as met.
      if (ready && ((firstPoll && timeoutMs === 0) || !expired)) {
        const detail = satisfied.length === 0 ? 'condition met' : `condition met: ${satisfied.join('; ')}`
        return { ready: true, reason: detail, ...evidence }
      }
      if (expired) {
        return { ready: false, reason: missing.length === 0 ? 'condition not met' : missing.join('; '), ...evidence }
      }
      firstPoll = false
      // Sleep between polls; a fixed-time condition schedules its next check at its own
      // boundary instead of inheriting the 200ms text/DOM polling granularity.
      const pollMs = hasTime && elapsedMs < timeMs ? Math.min(200, Math.max(1, timeMs - elapsedMs)) : 200
      const nextPollMs = Math.max(1, Math.min(pollMs, deadline - Date.now()))
      await delay(nextPollMs, signal)
    }
  }

  /** Produce an AI-friendly snapshot of the active tab. */
  protected async snapshotOperation(session: BrowserSessionId, request: BrowserSnapshotRequest = {}, signal?: AbortSignal): Promise<BrowserSnapshotResult> {
    const s = this.session(session)
    const tab = this.activeTab(s)
    signal?.throwIfAborted()
    // A tab that has never navigated is a blank, uncommitted view. The collector cannot answer in
    // it — there is no document to commit — so the call would sit out its whole budget before
    // saying anything. Answering the empty page immediately is both faster and more truthful.
    //
    // `about:blank` needs the same answer for a different reason: it HAS a document, so the collector
    // runs, finds nothing, and returns zero elements — indistinguishable from a real page with nothing
    // interactive. A caller then acts on it and receives success values, which is how a carrier swap
    // that started a fresh window looked like working tools operating on the wrong page (issue #37).
    const blankUrl = tab.url === '' || tab.url === 'about:blank'
    if (blankUrl) {
      return {
        url: tab.url,
        elements: [],
        truncated: false,
        blank: true,
        note: tab.url === ''
          ? 'no page has been opened in this browser yet'
          : 'the page is about:blank — nothing has been opened in this browser, so there is nothing to read or drive',
      }
    }
    const script = `(() => {${DEEP_DOM_SOURCE}${OBSERVATION_PRIORITY_SOURCE}
      const scopeSelector = ${JSON.stringify(request.selector ?? '')}
      const scopeRootIndex = ${JSON.stringify(request.rootIndex ?? null)}
      const depthLimit = ${JSON.stringify(request.depth)}
      const viewportOnly = ${JSON.stringify(request.viewportOnly === true)}
      const cap = ${String(this.snapshotMaxElements)}
      const SCAN_CAP = ${String(OBSERVATION_SCAN_MAX_CANDIDATES)}
      const SCAN_MS = ${String(OBSERVATION_SCAN_BUDGET_MS)}
      const url = location.href
      const title = document.title || undefined
      // Collect interactive elements from the top document AND from shadow
      // roots and same-origin iframes (cross-origin iframes stay opaque — the
      // browser forbids reading them, and so does this snapshot). Elements
      // inside iframes carry a frame flag so the model knows DOM selectors
      // are frame-scoped; coordinates below are always top-document.
      const probeMutationGeneration = () => { try { const probe = globalThis.__dshProbe; const value = probe && typeof probe.scanRoots === 'function' ? probe.scanRoots() : null; return value && typeof value.mutationGeneration === 'number' ? value.mutationGeneration : null } catch { return null } }
      const beforeMutationGeneration = probeMutationGeneration()
      const SELECTOR = 'input, textarea, select, button, a[href], [role="button"], [role="searchbox"], [contenteditable="true"]'
      const roots = __dshRoots()
      const rootIndexes = new Map(roots.map((root, index) => [root, index]))
      const rootIndexFor = el => rootIndexes.get(el.getRootNode())
      const els = []
      const seen = new Set()
      // Soft scan guardrail: a giant DOM must not hold the renderer hostage until the
      // operation timeout quarantines the guest. Stop at the candidate cap or the elapsed
      // budget, observe what was collected, and report the result as truncated instead.
      // The candidate cap only applies to unscoped reads: a scoped read has no use for the
      // page-wide candidates collected before its region, and stopping early would make it
      // answer empty for controls that exist further down the document.
      const scanStart = Date.now()
      let scanHalted = false
      let scanned = 0
      const collect = (doc, inFrame) => {
        if (scanHalted || seen.has(doc)) return
        seen.add(doc)
        const hosts = []
        for (const el of doc.querySelectorAll('*')) {
          scanned += 1
          if ((scanned & 255) === 0 && Date.now() - scanStart > SCAN_MS) scanHalted = true
          if (scanHalted || (scopeSelector === '' && els.length >= SCAN_CAP)) { scanHalted = true; break }
          if (Element.prototype.matches.call(el, SELECTOR)) els.push({ el, inFrame })
          if (el.shadowRoot) hosts.push({ doc: el.shadowRoot, inFrame })
          if (el.tagName === 'IFRAME') {
            try { const d = el.contentDocument; if (d) hosts.push({ doc: d, inFrame: true }) } catch { /* cross-origin */ }
          }
        }
        if (scanHalted) return
        for (const h of hosts) collect(h.doc, h.inFrame)
      }
      collect(document, false)
      // Absolute viewport coordinates in the TOP document: iframe content is
      // offset by each ancestor iframe's rect, so coordinate clicks land on
      // the right element no matter which frame it lives in.
      const absRect = (el, doc, rect) => {
        const r = rect || el.getBoundingClientRect()
        let x = r.x, y = r.y
        let d = doc
        while (d && d.defaultView && d.defaultView.frameElement) {
          const fr = d.defaultView.frameElement.getBoundingClientRect()
          x += fr.x; y += fr.y
          d = d.defaultView.frameElement.ownerDocument
        }
        return { x, y, w: r.width, h: r.height }
      }
      const selectorFor = (el) => {
        const parts = []
        for (let node = el; node && node.nodeType === 1 && node.tagName !== 'HTML'; node = node.parentElement) {
          let part = node.tagName.toLowerCase()
          if (node === el && node.name) part += '[name=' + JSON.stringify(node.name) + ']'
          const parent = node.parentElement || (node.parentNode && node.parentNode.nodeType === 11 ? node.parentNode : null)
          if (parent) {
            let count = 0
            let index = 0
            for (let sibling = parent.firstElementChild; sibling; sibling = sibling.nextElementSibling) {
              if (sibling.tagName === node.tagName) {
                count += 1
                if (sibling === node) index = count
              }
            }
            if (count > 1) part += ':nth-of-type(' + index + ')'
          }
          parts.unshift(part)
        }
        if (parts.length === 0) return ':scope'
        const anchor = el.getRootNode && el.getRootNode().nodeType === 11 ? ':host>' : ':scope>'
        return anchor + parts.join('>')
      }
      const out = []
      const hasScope = scopeSelector !== ''
      const hasDepthLimit = typeof depthLimit === 'number'
      const scopeSearchRoots = typeof scopeRootIndex === 'number' && Number.isInteger(scopeRootIndex) && scopeRootIndex >= 0 ? roots.slice(scopeRootIndex, scopeRootIndex + 1) : roots
      const scopes = !hasScope ? [document] : scopeSearchRoots.flatMap(root => [...root.querySelectorAll(scopeSelector)])
      if (hasScope && scopes.length === 0) return { url, title, elements: [], truncated: false, note: 'snapshot selector matched no region; re-observe or broaden selector' }
      const depthWithin = (el, root) => {
        const stop = root === document ? el.ownerDocument.documentElement : root
        let depth = 0, node = el
        while (node && node !== stop && depth < 1000) {
          node = node.parentNode || (node.getRootNode && node.getRootNode().host) || null
          depth += 1
        }
        return node === stop ? depth : -1
      }
      const inScope = el => scopes.some(root => root === document ? true : root === el || root.contains(el) || depthWithin(el, root) >= 0 || (root.contentDocument && el.ownerDocument === root.contentDocument))
      // Candidate pass: measure and classify every visible interactive element once,
      // then fill the budget by viewport priority instead of raw DOM order. DOM order
      // front-loads <header>/<nav> chrome on real pages, so a first-N cutoff never
      // reached the controls in the viewport the user had scrolled to.
      const vw = window.innerWidth
      const vh = window.innerHeight
      const classifyNeeded = !hasScope || viewportOnly
      const candidates = []
      let scanIndex = 0
      for (const { el, inFrame } of els) {
        scanIndex += 1
        if (hasScope && !inScope(el)) continue
        if (hasDepthLimit) {
          const scope = hasScope ? scopes.find(root => root === document ? true : root === el || root.contains(el) || (root.contentDocument && el.ownerDocument === root.contentDocument)) : document
          const scopedDepth = scope === undefined ? -1 : depthWithin(el, scope)
          if (scopedDepth < 0 || scopedDepth > depthLimit) continue
        }
        const r = el.getBoundingClientRect()
        // Cheap layout check first; only force style recalc when it passes.
        if (r.width < 4 || r.height < 4) continue
        const cs = getComputedStyle(el)
        if (cs.visibility === 'hidden' || cs.display === 'none') continue
        const kind = el.tagName === 'INPUT' ? (el.type === 'checkbox' ? 'checkbox' : (el.type === 'submit' || el.type === 'button' ? 'button' : 'input'))
          : el.tagName === 'TEXTAREA' ? 'textarea'
          : el.tagName === 'SELECT' ? 'select'
          : el.tagName === 'BUTTON' ? 'button'
          : el.tagName === 'A' ? 'link' : 'other'
        // An anchor wrapping only an image has no text: 4399.com's 1608 game links are all
        // <a href><img alt="名字"></a>, so every label came out empty and the whole page read as
        // "no interactive elements" while it was full of them.
        const imageAlt = el.tagName === 'A' || el.tagName === 'BUTTON'
          ? (el.querySelector('img[alt]')?.getAttribute('alt') ?? '')
          : ''
        const label = (el.getAttribute('aria-label') || el.placeholder || el.textContent || imageAlt
          || (el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'password' ? '' : el.value) || el.name || el.id || '').toString().replace(/\\s+/g, ' ').trim().slice(0, ${String(SNAPSHOT_LABEL_MAX)})
        if (!label && kind !== 'link') continue
        let a = absRect(el, el.ownerDocument, r)
        if (classifyNeeded) {
          // Layout geometry ignores scroll-container clipping: a control inside an
          // overflow-hidden container scrolled out of view still reports a perfectly
          // visible-looking box. Measure the clipped box so viewport classification
          // (and the coordinates a click would land on) match what the user sees.
          const clipped = __dshObsClip(el, r)
          a = clipped.width > 0 && clipped.height > 0
            ? absRect(el, el.ownerDocument, clipped)
            : { x: a.x, y: a.y, w: 0, h: 0 }
        }
        const candidate = { el, inFrame, kind, label, a, scanIndex, inView: true, near: true, position: 'in viewport', landmark: 'other', chrome: false }
        if (classifyNeeded) {
          const vp = __dshObsViewport(a, vw, vh)
          candidate.inView = vp.inView
          candidate.near = vp.near
          candidate.position = vp.position
          const climb = __dshObsClimb(el)
          candidate.landmark = climb.landmark
          candidate.chrome = climb.chrome
        }
        candidates.push(candidate)
      }
      // Explicitly scoped reads keep full subtree behavior in scan order; unscoped reads
      // fill the budget from the priority buckets (in-viewport main content first,
      // in-viewport chrome capped at a quarter of the budget, then near/off-screen content).
      const budgeted = hasScope
        ? (() => {
          const eligible = viewportOnly ? candidates.filter(c => c.inView) : candidates.slice()
          return { selected: eligible.slice(0, cap), omitted: eligible.slice(cap), eligibleCount: eligible.length }
        })()
        : __dshObsSelect(candidates, cap, viewportOnly)
      // selectorFor is expensive (a positional chain per element), so it runs only for
      // the elements that survived selection, never for discarded candidates.
      for (let i = 0; i < budgeted.selected.length; i += 1) {
        const c = budgeted.selected[i]
        out.push({
          ref: i + 1,
          kind: c.kind,
          label: c.label,
          selector: selectorFor(c.el),
          rootIndex: rootIndexFor(c.el),
          x: Math.round(c.a.x + c.a.w / 2),
          y: Math.round(c.a.y + c.a.h / 2),
          ...c.inFrame ? { frame: true } : {},
          observationPosition: c.position,
          observationInView: c.inView,
          observationNear: c.near,
          observationLandmark: c.landmark,
          observationChrome: c.chrome,
          observationWidth: c.a.w,
          observationHeight: c.a.h,
        })
      }
      const omittedRegions = __dshObsOmitted(budgeted.omitted)
      const challenge = ${CHALLENGE_DETECT_EXPRESSION}
      // The page's own URL is the authority on whether there is a document. The tracked tab.url is
      // a bookkeeping copy that can lag behind a navigation the browser performed itself, and a
      // stale copy made this check miss on a real about:blank tab.
      const blankPage = out.length === 0 && (url === '' || url === 'about:blank')
      // Independent of the element list: a page can mix DOM controls with a canvas that holds the
      // part the caller actually needs. Measured on sudoku.com — 60 links were collected and the
      // board, drawn on a canvas, was invisible in the same result.
      //
      // The thresholds keep a decorative canvas from claiming a page: at least 80x80 per canvas and
      // 10% of the viewport in total. Anything smaller is reported by nothing, which is right.
      let canvas
      if (blankPage !== true) {
        let area = 0
        let count = 0
        for (const c of document.querySelectorAll('canvas')) {
          const r = c.getBoundingClientRect()
          if (r.width < 80 || r.height < 80) continue
          count += 1
          area += r.width * r.height
        }
        const view = window.innerWidth * window.innerHeight
        if (count > 0 && view > 0 && area / view >= 0.1) canvas = true
      }
      const afterMutationGeneration = probeMutationGeneration()
      if (beforeMutationGeneration !== null && afterMutationGeneration !== null && beforeMutationGeneration !== afterMutationGeneration) throw new Error('stale_observation: the DOM changed while the snapshot was captured; retry observation')
      return {
        url,
        title,
        elements: out,
        ...afterMutationGeneration !== null ? { mutationGeneration: afterMutationGeneration } : {},
        truncated: budgeted.omitted.length > 0 || scanHalted === true,
        ...omittedRegions.length > 0 ? { omittedRegions } : {},
        challenge,
        ...blankPage === true
          ? {
            blank: true,
            note: 'the page is about:blank — nothing has been opened in this browser, so there is nothing to read or drive',
          }
          : {},
        ...canvas === true
          ? {
            canvas: true,
            note: out.length === 0
              ? 'this page draws its interface on a canvas, so there is no DOM content for a snapshot. '
                + 'Use dsh_browser_screenshot to see it, and coordinates with dsh_browser_click to act on it.'
              : 'part of this page is drawn on a canvas, which no element list can describe. The elements '
                + 'below are real; anything inside the canvas is only visible in dsh_browser_screenshot.',
          }
          : {},
      }
    })()`
    // Same hang guard as execute: a renderer that has not committed after
    // navigate would otherwise block snapshot forever.
    const timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS
    let result: { ok: true; value: unknown } | { ok: false; exception: string }
    try {
      result = await withTimeout(
        handleSendEvaluate(tab.handle, script, signal, operationCommandOptions(timeoutMs, signal)),
        timeoutMs,
        signal,
        `browser: snapshot timed out after ${timeoutMs}ms`,
        timedOut => { this.interrupt(tab.handle, timedOut) },
      ) as { ok: true; value: unknown } | { ok: false; exception: string }
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        this.quarantine(tab.handle)
        throw new BrowserError(
          'browser: snapshot timed out; the guest is quarantined while responsiveness is verified. Retry shortly, or close this tab or explicitly reset the session if it persists.',
          'BROWSER_SNAPSHOT_TIMEOUT',
          { cause: error },
        )
      }
      throw error
    }
    if (!result.ok) throw new BrowserError(`browser: snapshot evaluation failed: ${result.exception}`, 'BROWSER_SNAPSHOT_FAILED')
    const value = result.value as BrowserSnapshotResult
    return await this.mergeSnapshotObservation(tab, script, value, request, timeoutMs, signal)
  }

  /**
   * Read the active tab's accessibility tree: semantic roles/names/states for
   * every interactive node (Chrome's `computedRole`/`computedName` when
   * available, tag/attribute inference otherwise). Pierces same-origin
   * iframes and shadow roots like the snapshot; cross-origin frames stay
   * opaque. Coordinates are top-document viewport-relative, so a node can
   * also be driven by click/type.
   */
  protected async a11yOperation(session: BrowserSessionId, request: BrowserA11yRequest, signal?: AbortSignal): Promise<BrowserA11yResult> {
    const s = this.session(session)
    const tab = this.activeTab(s)
    signal?.throwIfAborted()
    // Same short-circuit as `snapshot`: a tab that never navigated has no committed document, so
    // the tree cannot be read and the call would spend its whole budget discovering that.
    if (tab.url === '') return { url: '', title: undefined, count: 0, nodes: [], truncated: false }
    const includeHidden = request.includeHidden === true
    // 150 rather than 500. The cap fills on any real page, and 500 nodes measured 38,953
      // characters — 10k-13k tokens for a single call. A caller that needs more asks for it.
      const maxNodes = Math.max(10, Math.min(5000, Math.floor(request.maxNodes ?? 150)))
    const selector = typeof request.selector === 'string' && request.selector.trim() !== '' ? request.selector : undefined
    const script = `(() => {${DEEP_DOM_SOURCE}${OBSERVATION_PRIORITY_SOURCE}
      const includeHidden = ${String(includeHidden)}
      const viewportOnly = ${JSON.stringify(request.viewportOnly === true)}
      const SCAN_CAP = ${String(OBSERVATION_SCAN_MAX_CANDIDATES)}
      const SCAN_MS = ${String(OBSERVATION_SCAN_BUDGET_MS)}
      const maxNodes = ${String(maxNodes)}
      const scopeSelector = ${JSON.stringify(selector ?? '')}
      const scopeRootIndex = ${JSON.stringify(request.rootIndex ?? null)}
      const depthLimit = ${JSON.stringify(request.depth ?? null)}
      const probeMutationGeneration = () => { try { const probe = globalThis.__dshProbe; const value = probe && typeof probe.scanRoots === 'function' ? probe.scanRoots() : null; return value && typeof value.mutationGeneration === 'number' ? value.mutationGeneration : null } catch { return null } }
      const beforeMutationGeneration = probeMutationGeneration()
      const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE'])
      const ACTIONABLE = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'switch', 'option', 'summary', 'treeitem', 'scrollbar'])
      const CONTENT_NAMED = new Set(['button', 'link', 'heading', 'summary', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem', 'option', 'listitem', 'switch', 'checkbox', 'radio', 'searchbox', 'textbox'])
      const out = []
      const rootIndexes = new Map(__dshRoots().map((root, index) => [root, index]))
      const rootIndexFor = el => rootIndexes.get(el.getRootNode())
      const seen = new Set()
      const labelMaps = new WeakMap()
      const visibleNameText = (el) => String(el.textContent || '').replace(/\\s+/g, ' ').trim()
      const labelFor = (el) => {
        const doc = el.ownerDocument
        let labels = labelMaps.get(doc)
        if (labels === undefined) {
          labels = new Map()
          for (const label of doc.querySelectorAll('label[for]')) {
            const target = label.getAttribute('for')
            if (target && !labels.has(target)) labels.set(target, label)
          }
          labelMaps.set(doc, labels)
        }
        return labels.get(el.id)
      }
      const visible = (el, rect) => {
        const cs = getComputedStyle(el)
        return rect.w >= 4 && rect.h >= 4 && cs.visibility !== 'hidden' && cs.display !== 'none'
      }
      const roleOf = (el) => {
        const computed = el.computedRole
        if (typeof computed === 'string' && computed && computed !== 'none' && computed !== 'generic') return computed
        const tag = String(el.tagName || '').toLowerCase()
        if (el instanceof HTMLAnchorElement) return el.hasAttribute('href') ? 'link' : 'generic'
        if (tag === 'button') return 'button'
        if (tag === 'textarea') return 'textbox'
        if (tag === 'select') return el.hasAttribute('multiple') ? 'listbox' : 'combobox'
        if (tag === 'img') return el.getAttribute('alt') === '' ? 'presentation' : 'img'
        if (/^h[1-6]$/.test(tag)) return 'heading'
        if (tag === 'ul' || tag === 'ol') return 'list'
        if (tag === 'li') return 'listitem'
        if (tag === 'nav') return 'navigation'
        if (tag === 'main') return 'main'
        if (tag === 'form') return 'form'
        if (tag === 'table') return 'table'
        if (tag === 'tr') return 'row'
        if (tag === 'td') return 'cell'
        if (tag === 'th') return 'columnheader'
        if (tag === 'dialog') return 'dialog'
        if (tag === 'summary') return 'button'
        if (tag === 'input') {
          const t = String(el.type || '').toLowerCase()
          if (t === 'checkbox') return 'checkbox'
          if (t === 'radio') return 'radio'
          if (t === 'range') return 'slider'
          if (t === 'number') return 'spinbutton'
          if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button'
          if (t === 'hidden') return 'none'
          if (t === 'search') return 'searchbox'
          return 'textbox'
        }
        return 'generic'
      }
      const nameOf = (el, role) => {
        const computed = el.computedName
        if (typeof computed === 'string' && computed && computed.trim() !== '') return computed.trim()
        const aria = el.getAttribute('aria-label')
        if (aria) return aria
        const labelledby = el.getAttribute('aria-labelledby')
        if (labelledby) {
          const ref = el.ownerDocument.getElementById(labelledby.split(/\\s+/)[0])
          if (ref) {
            const t = (ref.textContent || '').trim()
            if (t) return t
          }
        }
        if (el.hasAttribute('alt')) return el.getAttribute('alt')
        if (el.hasAttribute('title')) return el.getAttribute('title')
        if (el.placeholder) return el.placeholder
        if (CONTENT_NAMED.has(role)) {
          // Accessible names include descendant text: a button whose label lives in a span is
          // still named by that label. Reading only direct text nodes leaves the a11y tree blank
          // for exactly the composed buttons semantic targeting is supposed to reach.
          const t = visibleNameText(el)
          if (t) return t
        }
        if (el.id) {
          const lbl = labelFor(el)
          if (lbl) {
            const t = (lbl.textContent || '').trim()
            if (t) return t
          }
        }
        return ''
      }
      const valueOf = (el) => {
        if (el instanceof HTMLInputElement) return el.type === 'checkbox' || el.type === 'radio' || el.type === 'password' ? null : el.value
        if (el instanceof HTMLTextAreaElement) return el.value
        if (el instanceof HTMLSelectElement) {
          const o = el.options[el.selectedIndex]
          return o ? (o.textContent || '').trim() : null
        }
        if (el.isContentEditable) return (el.textContent || '').trim()
        return null
      }
      const statesOf = (el) => {
        const st = []
        if (!el.disabled) st.push('enabled'); else st.push('disabled')
        if (el.checked) st.push('checked'); else if (el.getAttribute('aria-checked') === 'false') st.push('unchecked')
        const expanded = el.getAttribute('aria-expanded')
        if (expanded === 'true') st.push('expanded')
        if (expanded === 'false') st.push('collapsed')
        if (el.required) st.push('required')
        if (el.readOnly) st.push('readonly')
        if (el.selected) st.push('selected')
        const pressed = el.getAttribute('aria-pressed')
        if (pressed === 'true') st.push('pressed')
        return st
      }
      const depthOf = (el, stopAt) => {
        if (el === stopAt) return 0
        let d = 0
        let p = el.parentElement
        while (p) {
          d++
          if (p === stopAt) return d
          p = p.parentElement
        }
        return d
      }
      // parentElement stops at every shadow/iframe boundary, so a control just inside one would
      // measure depth zero wherever the scope root is. The scoped limit climbs across boundaries
      // instead — through the shadow host or the frame element, exactly like the walk descends.
      const scopedDepthOf = (el, stopAt) => {
        let d = 0
        let node = el
        while (node && node !== stopAt && d < 1000) {
          let parent = node.parentElement
          if (!parent) {
            const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null
            parent = root && root.nodeType === 11 ? root.host : null
          }
          if (!parent) {
            const doc = node.ownerDocument
            parent = doc && doc.defaultView && doc.defaultView.frameElement ? doc.defaultView.frameElement : null
          }
          if (!parent) break
          node = parent
          d += 1
        }
        return d
      }
      const absRect = (el, doc, rect) => {
        const r = rect || el.getBoundingClientRect()
        let x = r.x, y = r.y
        let d = doc
        while (d && d.defaultView && d.defaultView.frameElement) {
          const fr = d.defaultView.frameElement.getBoundingClientRect()
          x += fr.x; y += fr.y
          d = d.defaultView.frameElement.ownerDocument
        }
        return { x, y, w: r.width, h: r.height }
      }
      const selectorFor = (el) => {
        const parts = []
        for (let node = el; node && node.nodeType === 1 && node.tagName !== 'HTML'; node = node.parentElement) {
          let part = node.tagName.toLowerCase()
          if (node === el && node.name) part += '[name=' + JSON.stringify(node.name) + ']'
          const parent = node.parentElement || (node.parentNode && node.parentNode.nodeType === 11 ? node.parentNode : null)
          if (parent) {
            let count = 0
            let index = 0
            for (let sibling = parent.firstElementChild; sibling; sibling = sibling.nextElementSibling) {
              if (sibling.tagName === node.tagName) {
                count += 1
                if (sibling === node) index = count
              }
            }
            if (count > 1) part += ':nth-of-type(' + index + ')'
          }
          parts.unshift(part)
        }
        if (parts.length === 0) return ':scope'
        const anchor = el.getRootNode && el.getRootNode().nodeType === 11 ? ':host>' : ':scope>'
        return anchor + parts.join('>')
      }
      const emitted = new Set()
      // Candidates are collected first and the budget is filled by viewport priority
      // afterwards (see the snapshot collector): raw DOM order spends the whole budget
      // on <header>/<nav> chrome before it ever reaches the scrolled-to viewport.
      const candidates = []
      const scanStart = Date.now()
      let scanHalted = false
      let scanned = 0
      const consider = (el, inFrame, baseDepth, stopAt) => {
        if (emitted.has(el)) return
        if (SKIP.has(el.tagName)) return
        const relDepth = depthOf(el, stopAt)
        const nodeDepth = baseDepth + relDepth
        // A scoped read measures depth from its own root: the scoped element is depth 0 even when
        // it sits inside an iframe or shadow root, so depth: 0 still returns the root itself.
        if (typeof depthLimit === 'number' && (stopAt !== undefined ? scopedDepthOf(el, stopAt) : nodeDepth) > depthLimit) return
        const role = roleOf(el)
        if (role === 'none' || role === 'presentation' || role === 'generic') return
        const name = nameOf(el, role)
        if (!name && !ACTIONABLE.has(role)) return
        const rawRect = el.getBoundingClientRect()
        let a = absRect(el, el.ownerDocument, rawRect)
        if (!includeHidden && !visible(el, a)) return
        if (scopeSelector === '' || viewportOnly) {
          // Same clipping correction as the snapshot collector: viewport classification
          // must measure the box the scroll containers leave visible, not layout geometry.
          const clipped = __dshObsClip(el, rawRect)
          a = clipped.width > 0 && clipped.height > 0
            ? absRect(el, el.ownerDocument, clipped)
            : { x: a.x, y: a.y, w: 0, h: 0 }
        }
        emitted.add(el)
        candidates.push({
          el,
          inFrame,
          role,
          name: name.slice(0, 120),
          value: valueOf(el),
          states: statesOf(el),
          depth: nodeDepth,
          a,
          scanIndex: candidates.length,
        })
      }
      const walkWithin = (root, inFrame, baseDepth, stopAt) => {
        if ((root.nodeType === 9 || root.nodeType === 11)) {
          if (seen.has(root)) return
          seen.add(root)
        }
        for (const el of root.querySelectorAll('*')) {
          scanned += 1
          if ((scanned & 255) === 0 && Date.now() - scanStart > SCAN_MS) scanHalted = true
          // Soft scan guardrail: stop at the candidate cap or the elapsed budget and report
          // truncated rather than timing out into quarantine. Scoped reads keep the old
          // cost profile: collection stops once the budget is filled in scan order.
          if (scanHalted || candidates.length >= SCAN_CAP) { scanHalted = true; return }
          // Scoped reads keep scan order, so collection stops once the budget is full —
          // but stopping early is truncation exactly like hitting the cap, and must be
          // reported as such instead of looking like a complete read.
          if (scopeSelector !== '' && candidates.length >= maxNodes) { scanHalted = true; return }
          if (SKIP.has(el.tagName)) continue
          if (el.shadowRoot) walkWithin(el.shadowRoot, inFrame, baseDepth + 1, stopAt)
          if (el.tagName === 'IFRAME') {
            try { const d = el.contentDocument; if (d) walkWithin(d, true, baseDepth + 1, stopAt) } catch { /* cross-origin */ }
          }
          consider(el, inFrame, baseDepth, stopAt)
        }
      }
      if (scopeSelector !== '') {
        // Validate once against the top document: a selector that cannot parse is a bad argument,
        // not an empty tree. Collection below evaluates it inside every reachable root as well.
        document.querySelectorAll(scopeSelector)
        let entries = []
        const collectRoots = (root, inFrame, baseDepth) => {
          if (seen.has(root)) return
          seen.add(root)
          entries.push({ root, inFrame, baseDepth })
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) collectRoots(el.shadowRoot, inFrame, baseDepth + 1)
            if (el.tagName === 'IFRAME') {
              try { const d = el.contentDocument; if (d) collectRoots(d, true, baseDepth + 1) } catch { /* cross-origin */ }
            }
          }
        }
        collectRoots(document, false, 0)
        if (typeof scopeRootIndex === 'number' && Number.isInteger(scopeRootIndex) && scopeRootIndex >= 0) entries = entries.filter(entry => rootIndexes.get(entry.root) === scopeRootIndex)
        seen.clear()
        const scopes = []
        for (const entry of entries) {
          for (const el of entry.root.querySelectorAll(scopeSelector)) scopes.push({ el, inFrame: entry.inFrame, baseDepth: entry.baseDepth })
        }
        for (const scope of scopes) {
          // Each match walks with its own depth budget: a root shared with an earlier, wider match
          // may hold controls that match excluded for depth but this one admits, so the descent
          // guard resets per match. Duplicate rows are still deduped by the emitted set.
          seen.clear()
          consider(scope.el, scope.inFrame, scope.baseDepth, scope.el)
          walkWithin(scope.el, scope.inFrame, scope.baseDepth, scope.el)
        }
      } else {
        walkWithin(document, false, 0)
      }
      // Fill the budget by viewport priority for unscoped reads; scoped reads keep scan
      // order. Refs are assigned and selector chains computed only for the nodes that
      // survived selection, in their original scan order.
      const vw = window.innerWidth
      const vh = window.innerHeight
      if (scopeSelector === '' || viewportOnly) {
        for (const c of candidates) {
          const vp = __dshObsViewport(c.a, vw, vh)
          c.inView = vp.inView
          c.near = vp.near
          c.position = vp.position
          const climb = __dshObsClimb(c.el)
          c.landmark = climb.landmark
          c.chrome = climb.chrome
        }
      }
      const budgeted = scopeSelector !== ''
        ? (() => {
          const eligible = viewportOnly ? candidates.filter(c => c.inView) : candidates.slice()
          return { selected: eligible.slice(0, maxNodes), omitted: eligible.slice(maxNodes), eligibleCount: eligible.length }
        })()
        : __dshObsSelect(candidates, maxNodes, viewportOnly)
      for (let i = 0; i < budgeted.selected.length; i += 1) {
        const c = budgeted.selected[i]
        out.push({
          ref: i + 1,
          role: c.role,
          name: c.name,
          value: c.value,
          states: c.states,
          depth: c.depth,
          selector: selectorFor(c.el),
          rootIndex: rootIndexFor(c.el),
          tag: String(c.el.tagName || '').toLowerCase(),
          x: Math.round(c.a.x + c.a.w / 2),
          y: Math.round(c.a.y + c.a.h / 2),
          ...c.inFrame ? { frame: true } : {},
          observationPosition: c.position,
          observationInView: c.inView,
          observationNear: c.near,
          observationLandmark: c.landmark,
          observationChrome: c.chrome,
          observationWidth: c.a.w,
          observationHeight: c.a.h,
        })
      }
      const omittedRegions = __dshObsOmitted(budgeted.omitted)
      const afterMutationGeneration = probeMutationGeneration()
      if (beforeMutationGeneration !== null && afterMutationGeneration !== null && beforeMutationGeneration !== afterMutationGeneration) throw new Error('stale_observation: the DOM changed while accessibility capture ran; retry observation')
      return { url: location.href, title: document.title || undefined, count: out.length, nodes: out, truncated: budgeted.omitted.length > 0 || scanHalted === true, ...omittedRegions.length > 0 ? { omittedRegions } : {}, ...afterMutationGeneration !== null ? { mutationGeneration: afterMutationGeneration } : {} }
    })()`
    const timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS
    let result: { ok: true; value: unknown } | { ok: false; exception: string }
    try {
      result = await withTimeout(
        handleSendEvaluate(tab.handle, script, signal, operationCommandOptions(timeoutMs, signal)),
        timeoutMs,
        signal,
        `browser: a11y timed out after ${timeoutMs}ms`,
        timedOut => { this.interrupt(tab.handle, timedOut) },
      ) as { ok: true; value: unknown } | { ok: false; exception: string }
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        this.quarantine(tab.handle)
        throw new BrowserError(
          'browser: a11y timed out; the guest is quarantined while responsiveness is verified. Retry shortly, or close this tab or explicitly reset the session if it persists.',
          'BROWSER_A11Y_TIMEOUT',
          { cause: error },
        )
      }
      throw error
    }
    if (!result.ok) throw new BrowserError(`browser: a11y evaluation failed: ${result.exception}`, 'BROWSER_A11Y_FAILED')
    const value = result.value as BrowserA11yResult
    const merged = await this.mergeA11yObservation(tab, script, value, request, timeoutMs, signal)
    this.record(s, 'a11y', { includeHidden, maxNodes }, true, { result: `${merged.count} nodes` })
    return merged
  }

  /** Check whether a human-verification challenge is blocking the active tab. */
  protected async detectChallengeOperation(session: BrowserSessionId, signal?: AbortSignal): Promise<BrowserChallenge> {
    const s = this.session(session)
    const tab = this.activeTab(s)
    signal?.throwIfAborted()
    const timeoutMs = PROVIDER_TIMEOUTS.action
    const result = await withTimeout(
      handleSendEvaluate(tab.handle, CHALLENGE_DETECT_EXPRESSION, signal, operationCommandOptions(timeoutMs, signal)),
      timeoutMs,
      signal,
      `browser: challenge detection timed out after ${timeoutMs}ms`,
      timedOut => { this.interrupt(tab.handle, timedOut) },
    )
    if (!result.ok) {
      throw new BrowserError(`browser: challenge detection failed: ${result.exception}`, 'BROWSER_CHALLENGE_DETECT_FAILED')
    }
    const value = result.value as BrowserChallenge
    return {
      blocked: value.blocked === true,
      kind: value.kind,
      reason: value.reason,
      ...value.recovery !== undefined ? { recovery: value.recovery } : {},
      ...typeof value.status === 'number' ? { status: value.status } : {},
    }
  }



}
