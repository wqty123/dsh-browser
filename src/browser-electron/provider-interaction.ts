import { DEFAULT_OPERATION_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
import { pageOperationScript } from '../browser/page-probe.ts'
import { DEEP_DOM_SOURCE } from '../browser/deep-dom.ts'
import { TARGET_RESOLUTION_SOURCE } from '../browser/target-resolution.ts'
import { paintCursor, type CursorAction } from './virtual-cursor.ts'
import type { BrowserCheckRequest, BrowserClearRequest, BrowserClickRequest, BrowserClickSequenceRequest, BrowserClickSequenceResult, BrowserElementTarget, BrowserPageOperationRequest, BrowserExecuteResult, BrowserFillRequest, BrowserFillResult, BrowserGetValueRequest, BrowserGetValueResult, BrowserScrapeRequest, BrowserSelectRequest, BrowserSelectResult, BrowserSessionId, BrowserSetValueRequest, BrowserSetValueResult, BrowserTypeRequest, BrowserTypeResult, BrowserScrollRequest, BrowserKeyRequest } from '../browser/types.ts'
import { BrowserError } from '../browser/types.ts'
import { PROVIDER_TIMEOUTS, KEY_SPECS, BROWSER_KEY_NAMES, TARGET_SCRIPT_GRACE_MS, pagePollSlice, withTimeout, scriptPoint, handleSendEvaluate, type ElectronViewHandle, type Session, type Tab, type CdpMouseParams, type CdpInsertTextParams } from './provider-core.ts'
import { ProviderObservation } from './provider-observation.ts'
import { fillFormScript } from './fill-form-script.ts'
import { EDITABLE_RETARGET_SOURCE } from './editable-retarget.ts'
import { FOCUSED_EDITABLE_SCRIPT } from './focused-editable-script.ts'
import { setValueBody } from './set-value-script.ts'
import { CONTENTEDITABLE_PREPARE_SOURCE } from './contenteditable-cdp.ts'
import { runContenteditableCdpInput, fillContenteditableRows, runClickSequence, verifyTypeReadback, expectedTypeValue, type TrustedInputDeps } from './provider-trusted-input.ts'
import { fixedOperationEvidence, fixedOperationJournal } from './provider-fixed-operation-journal.ts'
import { scrapePageOperation, type ScrapeOperationHost } from './provider-scrape-operation.ts'
import { contentPageOperation, type ContentOperationHost } from './provider-content-operation.ts'
import { getValuePageOperation, type GetValueOperationHost } from './provider-get-value-operation.ts'
import { classifyReadbackMismatch } from './readback-classification.ts'
import { networkHistoryOperation } from './provider-network-history.ts'
/** An in-page locate for one poll slice: `last` reports a miss, earlier slices answer `{ pending: true }`. */
type TargetScript = ((sliceMs: number, last: boolean) => string) & { readonly target: BrowserElementTarget; readonly body: string }
export abstract class ProviderInteraction extends ProviderObservation {
  private readonly agentInputMarks = new WeakMap<ElectronViewHandle, {
    mouse: { at: number; writing?: Promise<void> }
    key: { at: number; writing?: Promise<void> }
  }>()

  /** Mark CDP-originated input before dispatch so the page probe does not count it as human control. */
  private async markAgentInput(handle: ElectronViewHandle, kind: 'mouse' | 'key', signal?: AbortSignal): Promise<void> {
    let marks = this.agentInputMarks.get(handle)
    if (marks === undefined) {
      marks = { mouse: { at: 0 }, key: { at: 0 } }
      this.agentInputMarks.set(handle, marks)
    }
    const mark = marks[kind]
    // A marker remains useful through the probe's 300 ms suppression window. Reusing it avoids
    // doubling every mousemove in a drag into two serialized CDP round trips.
    if (Date.now() - mark.at < 250) return
    if (mark.writing !== undefined) { await mark.writing; return }
    const field = kind === 'mouse' ? 'agentMouseAt' : 'agentKeyAt'
    const writing = (async (): Promise<void> => {
      try {
        await withTimeout(handle.sendCommand('Runtime.evaluate', {
          expression: `globalThis.__dshProbe && (globalThis.__dshProbe.${field} = Date.now())`,
        }, { present: false, initialize: false }), PROVIDER_TIMEOUTS.interaction, signal, 'browser: agent-input marker timed out')
        mark.at = Date.now()
      } catch { /* Input still reports its own failure; the probe marker is best-effort. */ }
    })()
    mark.writing = writing
    try { await writing } finally { if (mark.writing === writing) mark.writing = undefined }
  }
  /** The dependency bundle every trusted-input pipeline consumes, bound to one session. */
  private trustedInputDeps(session: BrowserSessionId, s: Session): TrustedInputDeps {
    return {
      present: signal => this.present(s, signal),
      focusView: handle => this.focusView(handle),
      markAgentInput: (handle, kind, signal) => this.markAgentInput(handle, kind, signal),
      assertSameView: (locateHandle, liveHandle) => this.assertSameView(session, locateHandle, liveHandle),
      nonVisual: () => this.executionSource !== undefined && this.executionSource.live().preferences.vision.strategy === 'nonVisual',
    }
  }
  /** Trusted contenteditable input for one prepared editing host; see provider-trusted-input. */
  private contenteditableCdpInput(
    session: BrowserSessionId,
    s: Session,
    tab: Tab,
    prep: { token?: unknown; focused?: unknown; mac?: unknown; before?: unknown; insert?: unknown },
    mode: 'replace' | 'append' | 'clear',
    point: { x: number; y: number } | undefined,
    submit: boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ) {
    return runContenteditableCdpInput(this.trustedInputDeps(session, s), tab, prep, mode, point, submit, timeoutMs, signal)
  }
  /** Run a fixed browser operation; the request cannot contain a script. */
  async pageOperation(session: BrowserSessionId, request: BrowserPageOperationRequest, signal?: AbortSignal): Promise<BrowserExecuteResult> {
    if (request.operation === 'snapshot') return { ok: true, value: await this.snapshotOperation(session, request, signal) }
    if (request.operation === 'detectChallenge') return { ok: true, value: await this.detectChallengeOperation(session, signal) }
    if (request.operation === 'pageEpoch') return { ok: true, value: await this.pageEpochOperation(session, signal) }
    if (request.operation === 'fillSavedLogin') return this.fillSavedLoginOperation(session, request, signal)
    if (request.operation === 'getNetworkHistory') return networkHistoryOperation(this.activeTab(this.session(session)).handle, request.reset === true)
    if (request.operation === 'waitFor') return { ok: true, value: await this.waitForOperation(session, request, signal) }
    if (request.operation === 'a11y') return { ok: true, value: await this.a11yOperation(session, request, signal) }
    if (request.operation === 'setValue') return { ok: true, value: await this.setValue(session, request, signal) }
    if (request.operation === 'check') return { ok: true, value: await this.check(session, request, signal) }
    if (request.operation === 'selectOption') return { ok: true, value: await this.selectOption(session, request, signal) }
    if (request.operation === 'clearField') return { ok: true, value: await this.clearField(session, request, signal) }
    if (request.operation === 'fillForm') return { ok: true, value: await this.fillForm(session, request, signal) }
    if (request.operation === 'click') { await this.click(session, request, signal); return { ok: true, value: null } }
    if (request.operation === 'clickSequence') return { ok: true, value: await this.clickSequence(session, request, signal) }
    if (request.operation === 'type') return { ok: true, value: await this.type(session, request, signal) }
    if (request.operation === 'scroll') { await this.scroll(session, request, signal); return { ok: true, value: null } }
    if (request.operation === 'key') { await this.key(session, request, signal); return { ok: true, value: null } }
    if (request.operation === 'navigate') { await this.navigate(session, request, signal); return { ok: true, value: null } }
    if (request.operation === 'reload') { await this.reload(session, signal); return { ok: true, value: null } }
    if (request.operation === 'back') { await this.back(session, signal); return { ok: true, value: null } }
    if (request.operation === 'forward') { await this.forward(session, signal); return { ok: true, value: null } }
    if (request.operation === 'scrape' || request.operation === 'content' || request.operation === 'getValue') {
      const host: ScrapeOperationHost & ContentOperationHost & GetValueOperationHost = {
        contentMaxChars: this.contentMaxChars,
        session: id => this.session(id),
        activeTab: s => this.activeTab(s),
        interrupt: (handle, timedOut) => this.interrupt(handle, timedOut),
        record: (s, action, params, ok, detail) => this.record(s, action, params, ok, detail),
        frameContexts: tab => this.cdpFrameContexts(tab),
        evaluateFrame: (tab, frameTargetId, script, operationTimeoutMs, operationSignal) => this.evaluateFrameCollector(tab, frameTargetId, script, operationTimeoutMs, operationSignal),
        closedShadowText: (tab, frameTargetId) => this.closedShadowText(tab, frameTargetId),
        buildTargetScript: (spec, timeoutMs, body) => this.buildTargetScript(spec, timeoutMs, body),
        runTargetScript: (tab, script, timeoutMs, operationSignal, errorCode, errorLabel) => this.runTargetScript(tab, script, timeoutMs, operationSignal, errorCode, errorLabel),
      }
      if (request.operation === 'scrape') return scrapePageOperation(host, session, request, signal)
      if (request.operation === 'content') return contentPageOperation(host, session, request, signal)
      return getValuePageOperation(host, session, request, signal)
    }
    if (request.operation === 'pointer') return this.continuousPointer(session, request, signal)
    if (request.operation === 'hover') return this.trustedHover(session, request, signal)
    const script = pageOperationScript(request)
    if (request.operation === 'drag') {
      return this.dispatchPointer(session, request.from, request.to, request.steps, signal)
    }
    if (request.operation === 'probe' && request.method === 'hoverAt') {
      const point = { x: Number(request.args?.[0]), y: Number(request.args?.[1]) }
      return this.dispatchPointer(session, point, undefined, 1, signal)
    }
    return this.evaluateFixedPageOperation(session, request, script, signal)
  }

  /**
   * Evaluate the script that implements a fixed operation without treating that generated
   * script as the user's operation. User-level fixed operations append semantic evidence;
   * probe/read infrastructure stays out of history entirely.
   */
  private async evaluateFixedPageOperation(
    session: BrowserSessionId,
    request: BrowserPageOperationRequest,
    script: string,
    signal?: AbortSignal,
  ): Promise<BrowserExecuteResult> {
    const result = await this.evaluatePage(session, { script, trustedInternal: true }, signal)
    const journal = fixedOperationJournal(request)
    if (journal !== undefined) {
      const evidence = result.ok
        ? fixedOperationEvidence(request, result.value)
        : { ok: false, error: result.exception.slice(0, 500) }
      this.record(this.session(session), journal.action, journal.params, evidence.ok, evidence)
    }
    return result
  }

  /** Move the trusted pointer without pressing; Chromium routes the hover into OOPIFs itself. */
  private async trustedHover(
    session: BrowserSessionId,
    request: { readonly x: number; readonly y: number },
    signal?: AbortSignal,
  ): Promise<BrowserExecuteResult> {
    const x = Number(request.x)
    const y = Number(request.y)
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      throw new BrowserError('browser: hover coordinates must be finite nonnegative viewport pixels', 'BROWSER_POINTER_INVALID')
    }
    const s = this.session(session)
    const handle = await this.present(s, signal)
    await this.markAgentInput(handle, 'mouse', signal)
    await withTimeout(
      handle.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 } satisfies CdpMouseParams),
      PROVIDER_TIMEOUTS.interaction,
      signal,
      'browser: hover input timed out',
    )
    return { ok: true, value: { x, y } }
  }

  /** Run one continuous trusted-pointer operation without falling back to synthetic page events. */
  private async continuousPointer(
    session: BrowserSessionId,
    request: { readonly action: 'down' | 'move' | 'up'; readonly x?: number; readonly y?: number },
    signal?: AbortSignal,
  ): Promise<BrowserExecuteResult> {
    const action = request.action
    const x = Number(request.x)
    const y = Number(request.y)
    const needsPoint = action !== 'up' || request.x !== undefined || request.y !== undefined
    if ((needsPoint && (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0)) || (request.x === undefined) !== (request.y === undefined)) {
      throw new BrowserError('browser: pointer coordinates must be finite nonnegative viewport pixels', 'BROWSER_POINTER_INVALID')
    }
    if (this.executionSource?.live().preferences.vision.strategy === 'nonVisual') {
      throw new BrowserError('browser: continuous pointer input requires the visual strategy', 'BROWSER_NON_VISUAL_COORDINATES')
    }
    const s = this.session(session)
    const presented = await this.present(s, signal)
    const held = this.heldPointers.get(session)
    if (action === 'down' && held !== undefined) {
      throw new BrowserError('browser: pointer is already down; move it or release it before pressing again', 'BROWSER_POINTER_STATE')
    }
    const requireHeld = (): NonNullable<typeof held> => {
      if (held === undefined) throw new BrowserError('browser: pointer is not down in this session', 'BROWSER_POINTER_STATE')
      return held
    }
    const handle = action === 'down' ? presented : requireHeld().handle
    if (action !== 'down' && handle !== presented) {
      const current = requireHeld()
      this.heldPointers.delete(session)
      // Release on the view that was pressed, never on the tab the human switched to.
      void handle.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: current.x, y: current.y, button: 'left', buttons: 0, clickCount: 1,
      } satisfies CdpMouseParams).catch(() => {})
      throw new BrowserError('browser: the active tab changed while the pointer was down; the original press was released best-effort', 'BROWSER_POINTER_STATE')
    }
    if (action !== 'down') {
      const current = requireHeld()
      const epoch = await this.pageEpochOperation(session, signal)
      if (current.epoch !== undefined && epoch !== undefined && JSON.stringify(epoch) !== JSON.stringify(current.epoch)) {
        this.heldPointers.delete(session)
        void handle.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: current.x, y: current.y, button: 'left', buttons: 0, clickCount: 1,
        } satisfies CdpMouseParams).catch(() => {})
        throw new BrowserError('browser: the document changed while the pointer was down; the original press was released best-effort', 'BROWSER_POINTER_STATE')
      }
    }
    const viewport = await withTimeout(
      handleSendEvaluate(handle, '({width:innerWidth,height:innerHeight})'),
      PROVIDER_TIMEOUTS.interaction, signal, 'browser: pointer viewport check timed out',
    )
    if (!viewport.ok) throw new BrowserError('browser: could not read the pointer viewport', 'BROWSER_POINTER_INVALID')
    const size = viewport.value as { width: number; height: number }
    const endX = action === 'up' && request.x === undefined ? requireHeld().x : x
    const endY = action === 'up' && request.y === undefined ? requireHeld().y : y
    if (endX >= size.width || endY >= size.height) {
      return { ok: true, value: JSON.stringify({ ok: false, reason: 'pointer point must be inside the current viewport' }) }
    }
    const send = async (params: CdpMouseParams): Promise<void> => {
      await this.markAgentInput(handle, 'mouse', signal)
      signal?.throwIfAborted()
      this.assertSameView(session, handle, this.activeTab(s).handle)
      await withTimeout(handle.sendCommand('Input.dispatchMouseEvent', { ...params }), PROVIDER_TIMEOUTS.interaction, signal, 'browser: pointer input timed out')
    }
    if (action === 'down') {
      const epoch = await this.pageEpochOperation(session, signal)
      await send({ type: 'mouseMoved', x: endX, y: endY, buttons: 0 })
      try {
        await send({ type: 'mousePressed', x: endX, y: endY, button: 'left', buttons: 1, clickCount: 1 })
      } catch (error) {
        void handle.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: endX, y: endY, button: 'left', buttons: 0, clickCount: 1 } satisfies CdpMouseParams).catch(() => {})
        throw error
      }
      this.heldPointers.set(session, { handle, x: endX, y: endY, ...epoch !== undefined ? { epoch } : {} })
    } else if (action === 'move') {
      const current = requireHeld()
      await send({ type: 'mouseMoved', x: endX, y: endY, button: 'left', buttons: 1 })
      current.x = endX
      current.y = endY
    } else {
      const current = requireHeld()
      if (endX !== current.x || endY !== current.y) await send({ type: 'mouseMoved', x: endX, y: endY, button: 'left', buttons: 1 })
      await send({ type: 'mouseReleased', x: endX, y: endY, button: 'left', buttons: 0, clickCount: 1 })
      this.heldPointers.delete(session)
    }
    return { ok: true, value: JSON.stringify({ ok: true, action, x: endX, y: endY, held: action !== 'up' }) }
  }
  /** Send page pointer input through CDP while preserving presentation and cancellation policy. */
  private async dispatchPointer(
    session: BrowserSessionId,
    from: { readonly x: number; readonly y: number },
    to: { readonly x: number; readonly y: number } | undefined,
    steps: number,
    signal?: AbortSignal,
  ): Promise<BrowserExecuteResult> {
    const coordinates = [from.x, from.y, ...to === undefined ? [] : [to.x, to.y]]
    if (coordinates.some(value => !Number.isFinite(value) || value < 0)) {
      throw new BrowserError('browser: pointer coordinates must be finite nonnegative viewport pixels', 'BROWSER_POINTER_INVALID')
    }
    if (to !== undefined && this.executionSource?.live().preferences.vision.strategy === 'nonVisual') {
      throw new BrowserError('browser: coordinate dragging requires the visual strategy', 'BROWSER_NON_VISUAL_COORDINATES')
    }
    const s = this.session(session)
    const handle = await this.present(s, signal)
    const viewport = await withTimeout(
      handleSendEvaluate(handle, '({width:innerWidth,height:innerHeight})'),
      PROVIDER_TIMEOUTS.interaction, signal, 'browser: pointer viewport check timed out',
    )
    if (!viewport.ok) throw new BrowserError('browser: could not read the pointer viewport', 'BROWSER_POINTER_INVALID')
    const size = viewport.value as { width: number; height: number }
    if (from.x >= size.width || from.y >= size.height || (to !== undefined && (to.x >= size.width || to.y >= size.height))) {
      return { ok: true, value: JSON.stringify(to === undefined ? false : { ok: false, reason: 'drag points must be inside the current viewport' }) }
    }
    const send = async (params: CdpMouseParams): Promise<void> => {
      await this.markAgentInput(handle, 'mouse', signal)
      signal?.throwIfAborted()
      this.assertSameView(session, handle, this.activeTab(s).handle)
      await withTimeout(handle.sendCommand('Input.dispatchMouseEvent', { ...params }), PROVIDER_TIMEOUTS.interaction, signal, 'browser: pointer input timed out')
    }
    await send({ type: 'mouseMoved', x: from.x, y: from.y, buttons: 0 })
    if (to === undefined) return { ok: true, value: 'true' }
    let at = from
    let held = true
    try {
      await send({ type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 })
      const count = Math.max(1, Math.min(Math.trunc(steps) || 12, 60))
      for (let step = 1; step <= count; step += 1) {
        const next = { x: from.x + (to.x - from.x) * step / count, y: from.y + (to.y - from.y) * step / count }
        await send({ type: 'mouseMoved', ...next, button: 'left', buttons: 1 })
        at = next
      }
      // Native HTML drag targets need a final drag-over before releasing at the destination.
      await send({ type: 'mouseMoved', ...to, button: 'left', buttons: 1 })
      await send({ type: 'mouseReleased', ...to, button: 'left', buttons: 0, clickCount: 1 })
      held = false
      return { ok: true, value: JSON.stringify({ ok: true, moved: count, at: to }) }
    } finally {
      if (held) {
        await withTimeout(
          handle.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 }),
          1_000, undefined, 'browser: pointer release timed out',
        ).catch(() => {})
      }
    }
  }
  /**
   * Click at viewport coordinates, or at a located element's center when a
   * `target` (css/text/xpath) is given. CDP mousePressed + mouseReleased.
   */
  protected async click(
    session: BrowserSessionId,
    request: BrowserClickRequest | { readonly target: BrowserElementTarget },
    signal?: AbortSignal,
  ): Promise<void> {
    const s = this.session(session)
    // The locate view can change while waiting; dispatch below re-reads the live one.
    const locateHandle = this.activeTab(s).handle
    signal?.throwIfAborted()
    let x = 0
    let y = 0
    if ('target' in request) {
      // Semantic targeting: locate in-page, scroll into view, wait for compositor stability, then return viewport center.
      const locateMs = PROVIDER_TIMEOUTS.lookup
      const body = `
        const absRect = node => {
          const r = node.getBoundingClientRect()
          let ax = r.x, ay = r.y
          let d = node.ownerDocument
          while (d && d.defaultView && d.defaultView.frameElement) {
            const fr = d.defaultView.frameElement.getBoundingClientRect()
            ax += fr.x; ay += fr.y
            d = d.defaultView.frameElement.ownerDocument
          }
          return { x: ax, y: ay, width: r.width, height: r.height }
        }
        const nextFrame = () => new Promise(resolve => {
          if (typeof requestAnimationFrame !== 'function') { setTimeout(resolve, 16); return }
          let done = false
          const finish = () => { if (!done) { done = true; resolve() } }
          const timer = setTimeout(finish, 50)
          requestAnimationFrame(() => { clearTimeout(timer); finish() })
        })
        const position = () => ({ rect: absRect(el), x: scrollX, y: scrollY })
        // Wait briefly for stable scroll/target geometry before clicking.
        const settledPosition = async () => {
          let previous = position()
          let stableFrames = 0
          for (let frame = 0; frame < 24; frame += 1) {
            await nextFrame()
            const current = position()
            const stable = Math.abs(current.rect.x - previous.rect.x) <= 0.5
              && Math.abs(current.rect.y - previous.rect.y) <= 0.5
              && Math.abs(current.x - previous.x) <= 0.5
              && Math.abs(current.y - previous.y) <= 0.5
            if (stable) {
              stableFrames += 1
              if (stableFrames >= 2) return current
            } else {
              stableFrames = 0
            }
            previous = current
          }
          return position()
        }
        if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') {
          return { ok: false, error: 'not_enabled: target is disabled; choose an enabled control or complete the prerequisite first', errorClass: 'not_enabled' }
        }
        // Let an older smooth scroll finish before scrollIntoView chooses the target alignment.
        await settledPosition()
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' })
        const settled = await settledPosition()
        if (!el.isConnected) {
          return { ok: false, error: 'target was replaced while scrolling; retry the click against the current page' }
        }
        const r = settled.rect
        if ((r.width <= 0 || r.height <= 0) || !Number.isFinite(r.x) || !Number.isFinite(r.y)) {
          return { ok: false, error: 'not_visible: target is not visible after scrolling; re-observe the current page instead of clicking blind', errorClass: 'not_visible' }
        }
        const hitX = Math.round(r.x + r.width / 2)
        const hitY = Math.round(r.y + r.height / 2)
        const hit = document.elementFromPoint(hitX, hitY)
        let insideHost = false
        for (let root = el.getRootNode && el.getRootNode(); root && root.host; root = root.host.getRootNode()) insideHost = insideHost || hit === root.host
        const inShadowChain = (node, leaf) => { for (let root = leaf.getRootNode && leaf.getRootNode(); root && root.host; root = root.host.getRootNode()) if (node === root.host) return true; return false }
        const composedContains = (host, node) => {
          for (let current = node; current;) { if (current === host) return true; current = current.assignedSlot || current.parentNode || ((current.getRootNode && current.getRootNode().host) || null) }
          return false
        }
        const preciseShadowHit = (node, leaf, x, y) => { let hit = node; for (let root = leaf.getRootNode && leaf.getRootNode(); root && root.host; root = root.host.getRootNode()) if (hit === root.host && typeof root.elementFromPoint === 'function') hit = root.elementFromPoint(x, y) || hit; return hit }
        let framed = false
        if (el.ownerDocument !== document) {
          const local = el.getBoundingClientRect()
          let framePointX = local.x + local.width / 2, framePointY = local.y + local.height / 2
          const innerHit = preciseShadowHit(el.ownerDocument.elementFromPoint(Math.round(framePointX), Math.round(framePointY)), el, Math.round(framePointX), Math.round(framePointY))
          if (innerHit && innerHit !== el && !composedContains(el, innerHit) && !innerHit.contains(el) && !inShadowChain(innerHit, el)) return { ok: false, error: 'covered: ' + innerHit.tagName + (innerHit.id ? '#' + innerHit.id : '') + ' receives the click inside the iframe; dismiss the overlay or choose the visible control', errorClass: 'covered' }
          for (let frame = el.ownerDocument.defaultView && el.ownerDocument.defaultView.frameElement; frame; frame = frame.ownerDocument.defaultView && frame.ownerDocument.defaultView.frameElement) {
            framed = true
            const fr = frame.getBoundingClientRect()
            framePointX += fr.x
            framePointY += fr.y
            const parentHit = preciseShadowHit(frame.ownerDocument.elementFromPoint(Math.round(framePointX), Math.round(framePointY)), frame, Math.round(framePointX), Math.round(framePointY))
            if (parentHit && parentHit !== frame && !inShadowChain(parentHit, frame)) return { ok: false, error: 'covered: ' + parentHit.tagName + (parentHit.id ? '#' + parentHit.id : '') + ' receives the click over the enclosing iframe; dismiss the overlay or choose the visible control', errorClass: 'covered' }
          }
        }
        insideHost = insideHost || framed
        if (hit && hit !== el && insideHost !== true && !composedContains(el, hit) && !hit.contains(el)) {
          const hitName = hit.tagName + (hit.id ? '#' + hit.id : '') + (hit.className && typeof hit.className === 'string' ? '.' + hit.className.trim().split(/\s+/)[0] : '')
          return { ok: false, error: 'covered: ' + hitName + ' receives the click at the target center; dismiss the overlay or choose the visible control', errorClass: 'covered' }
        }
        return { ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      `
      const script = this.buildTargetScript(request.target, locateMs, body)
      if (request.target.frameTargetId !== undefined) await this.scrollCdpFrameIntoView(this.activeTab(s), request.target.frameTargetId)
      const out = await this.runTargetScript(this.activeTab(s), script, locateMs, signal, 'BROWSER_CLICK_FAILED', 'browser: click')
      x = Number(out.x)
      y = Number(out.y)
      if (request.target.frameTargetId !== undefined) {
        const offset = await this.cdpFrameOffset(this.activeTab(s), request.target.frameTargetId)
        x += Math.round(offset.x)
        y += Math.round(offset.y)
      }
    } else {
      // Non-visual mode refuses coordinate clicks; semantic targets remain actionable.
      if (this.executionSource !== undefined && this.executionSource.live().preferences.vision.strategy === 'nonVisual') {
        throw new BrowserError(
          'browser: the configured non-visual strategy refuses coordinate clicks — pass a semantic target instead, e.g. target { by: "text", value: "Sign in" }, which locates the element from the DOM and clicks its centre',
          'BROWSER_NON_VISUAL_COORDINATES',
        )
      }
      x = request.x
      y = request.y
    }
    // Input.* requires a current display surface; present returns the handle receiving input after any renderer replacement.
    const handle = await this.present(s, signal)
    // Refuse cross-tab dispatch: Chromium can report success even when coordinates belong to another page.
    if ('target' in request) this.assertSameView(session, locateHandle, handle)
    const timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS
    const send = async (params: Record<string, unknown>, label: string): Promise<unknown> => {
      await this.markAgentInput(handle, 'mouse', signal)
      signal?.throwIfAborted()
      return withTimeout(
        handle.sendCommand('Input.dispatchMouseEvent', params),
        timeoutMs,
        signal,
        `browser: click ${label} timed out after ${timeoutMs}ms`,
      )
    }
    // Paint the synthetic pointer before the mouse sequence so overlay evaluation cannot interleave or race navigation.
    await this.showCursorSettled(handle, x, y, 'click', 'click', true)
    // Chromium routes mousePressed to the current hover target rather than hit-testing.
    // Move first so even the first click on a fresh tab is self-contained.
    try {
      await send({ type: 'mouseMoved', x, y, buttons: 0 } satisfies CdpMouseParams, 'move')
    } catch (error) {
      throw new BrowserError(`browser: click failed: ${String(error)}`, 'BROWSER_CLICK_FAILED', { cause: error })
    }
    const release = (): void => {
      // Compensate on the handle the press may have landed on, never a newly active tab.
      void handle
        .sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button: 'left',
          buttons: 0,
          clickCount: 1,
        } satisfies CdpMouseParams)
        .catch(() => {})
    }
    try {
      await send({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, 'press')
    } catch (error) {
      // The press may still land late; release best-effort so the button is
      // never left in a stuck pressed state.
      release()
      throw new BrowserError(`browser: click failed: ${String(error)}`, 'BROWSER_CLICK_FAILED', { cause: error })
    }
    try {
      await send({ type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, 'release')
    } catch (error) {
      // The press already landed; retry the release so the button is not
      // left pressed before surfacing the failure.
      release()
      throw new BrowserError(`browser: click failed: ${String(error)}`, 'BROWSER_CLICK_FAILED', { cause: error })
    }
    this.record(s, 'click', 'target' in request ? { target: request.target } : { x, y }, true)
  }
  /** Click many points in order, once; see provider-trusted-input for the wire sequence. */
  protected async clickSequence(
    session: BrowserSessionId,
    request: BrowserClickSequenceRequest,
    signal?: AbortSignal,
  ): Promise<BrowserClickSequenceResult> {
    return runClickSequence(this.trustedInputDeps(session, this.session(session)), request, signal)
  }
  /**
   * Type into the focused element, or focus a located element (css/text/xpath)
   * first and then insert the text.
   */
  protected async type(
    session: BrowserSessionId,
    request: BrowserTypeRequest,
    signal?: AbortSignal,
  ): Promise<BrowserTypeResult> {
    const s = this.session(session)
    // The view the locate runs against. It can stop being the session's active view while
    // the locate waits (the human is invited to drive the same window), so the input below
    // goes to the handle `present` reports instead of this one.
    const locateHandle = this.activeTab(s).handle
    signal?.throwIfAborted()
    const target = request.target
    const hasTarget = target !== undefined
    let cursorPoint: { x: number; y: number } | undefined
    if (hasTarget) {
      const locateMs = PROVIDER_TIMEOUTS.lookup
      const script = this.buildTargetScript(target, locateMs, `
        ${EDITABLE_RETARGET_SOURCE}
        const retarget = retargetEditableInput(el, false)
        if (retarget.error !== undefined) return { ok: false, error: retarget.error, errorClass: retarget.errorClass }
        el = retarget.el
        const tag = el.tagName
        const type = (el.type || '').toLowerCase()
        const editable = el.isContentEditable === true || tag === 'TEXTAREA' || (tag === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(type))
        if (el.disabled === true) return { ok: false, error: 'not_enabled: target is disabled; enable it or choose another input', errorClass: 'not_enabled' }
        if (el.readOnly === true) return { ok: false, error: 'not_editable: target is read-only; choose an editable input', errorClass: 'not_editable' }
        if (!editable) return { ok: false, error: tag === 'SELECT' ? 'not_editable: target is a <select> and takes no typed text; use dsh_browser_input with the visible option text or optionIndex' : 'not_editable: target is not a text-editable control; use click/key for buttons or choose an input', errorClass: 'not_editable' }
        if (editable) {
          // Clicking opens overlays; yield once so the page can move focus before insertion.
          const root = typeof el.getRootNode === 'function' ? el.getRootNode() : el.ownerDocument
          const before = root && 'activeElement' in root ? root.activeElement : null
          const beforeDoc = el.ownerDocument ? el.ownerDocument.activeElement : null
          el.click()
          await new Promise(resolve => setTimeout(resolve, 0))
          const active = root && 'activeElement' in root ? root.activeElement : null
          const docActive = el.ownerDocument ? el.ownerDocument.activeElement : null
          const candidate = active !== el ? active : docActive
          const textLike = node => node && node.disabled !== true && node.readOnly !== true && (node.isContentEditable === true || node.tagName === 'TEXTAREA' || (node.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(String(node.type || '').toLowerCase())))
          const focusMoved = (active !== before && active !== null) || (docActive !== beforeDoc && docActive !== null)
          if (active !== el && !(focusMoved && textLike(candidate))) el.focus()
        } else el.focus()
        return { ok: true }
      `)
      const locateTab = this.activeTab(s)
      if (target.frameTargetId !== undefined) await this.scrollCdpFrameIntoView(locateTab, target.frameTargetId)
      const out = await this.runTargetScript(locateTab, script, locateMs, signal, 'BROWSER_TYPE_FAILED', 'browser: type')
      cursorPoint = scriptPoint(out)
      if (cursorPoint !== undefined) this.showCursor(locateTab.handle, cursorPoint.x, cursorPoint.y, 'click', 'type', true)
    }
    const text = request.text
    const timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS
    const handle = await this.present(s, signal)
    if (hasTarget) this.assertSameView(session, locateHandle, handle)
    if (hasTarget && cursorPoint !== undefined) {
      // OOPIF focus is hierarchical: JS focus() inside the child document does not reliably move
      // the browser's input focus across the embedding boundary. Focus the located editable with
      // the same trusted top-document mouse sequence a semantic click uses, then let Input.insertText
      // follow Chromium's focused OOPIF naturally.
      let focusX = cursorPoint.x
      let focusY = cursorPoint.y
      if (target?.frameTargetId !== undefined) {
        const offset = await this.cdpFrameOffset(this.activeTab(s), target.frameTargetId)
        focusX += Math.round(offset.x)
        focusY += Math.round(offset.y)
      }
      try {
        await this.markAgentInput(handle, 'mouse', signal)
        await withTimeout(handle.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: focusX, y: focusY, buttons: 0 } satisfies CdpMouseParams), timeoutMs, signal, 'browser: type focus move timed out')
        await withTimeout(handle.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: focusX, y: focusY, button: 'left', buttons: 1, clickCount: 1 } satisfies CdpMouseParams), timeoutMs, signal, 'browser: type focus press timed out')
        await withTimeout(handle.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: focusX, y: focusY, button: 'left', buttons: 0, clickCount: 1 } satisfies CdpMouseParams), timeoutMs, signal, 'browser: type focus release timed out')
      } catch (error) {
        throw new BrowserError(`browser: type could not focus its target: ${String(error)}`, 'BROWSER_TYPE_NO_FOCUS', { cause: error })
      }
    }
    const focus = await withTimeout(
      target?.frameTargetId !== undefined
        ? this.evaluateTargetExpression(this.activeTab(s), target, FOCUSED_EDITABLE_SCRIPT)
        : handleSendEvaluate(handle, FOCUSED_EDITABLE_SCRIPT, signal),
      PROVIDER_TIMEOUTS.lookup,
      signal,
      `browser: type focus check timed out after ${PROVIDER_TIMEOUTS.lookup}ms`,
    )
    if (!focus.ok) throw new BrowserError(`browser: type failed: ${focus.exception}`, 'BROWSER_TYPE_FAILED')
    const focused = focus.value as { editable?: unknown; active?: unknown; sensitive?: unknown; value?: unknown; valueLength?: unknown } | null
    if (focused?.editable !== true) {
      const active = typeof focused?.active === 'string' ? `focus is on ${focused.active}` : 'nothing has focus'
      throw new BrowserError(`browser: type needs a focused text field, and ${active}; pass a target, or tap the field first`, 'BROWSER_TYPE_NO_FOCUS')
    }
    try {
      await this.markAgentInput(handle, 'key', signal)
      signal?.throwIfAborted()
      const characters = Array.from(text)
      const dispatchCharacter = async (character: string): Promise<void> => {
        const keyParams = { key: character, code: '', text: character, unmodifiedText: character }
        await withTimeout(handle.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: character, code: '' }), timeoutMs, signal, `browser: type keydown timed out after ${timeoutMs}ms`)
        try {
          await withTimeout(handle.sendCommand('Input.dispatchKeyEvent', { type: 'char', ...keyParams }), timeoutMs, signal, `browser: type character timed out after ${timeoutMs}ms`)
        } finally {
          void handle.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: character, code: '' }).catch(() => {})
        }
      }
      if (request.keyEvents === true) {
        for (const character of characters) await dispatchCharacter(character)
      } else {
        const last = characters.pop()
        if (characters.length > 0) {
          await withTimeout(
            handle.sendCommand('Input.insertText', { text: characters.join('') } satisfies CdpInsertTextParams),
            timeoutMs,
            signal,
            `browser: type timed out after ${timeoutMs}ms`,
          )
        }
        if (last !== undefined) {
          // The final character uses key events so autocomplete/date handlers observe real input.
          await dispatchCharacter(last)
        }
      }
    } catch (error) {
      throw new BrowserError(`browser: type failed: ${String(error)}`, 'BROWSER_TYPE_FAILED', { cause: error })
    }
    let readbackVerified: boolean | undefined
    let actualValue: string | undefined
    let readbackMismatch: string | undefined
    try {
      const afterFocus = await withTimeout(
        target?.frameTargetId !== undefined
          ? this.evaluateTargetExpression(this.activeTab(s), target, FOCUSED_EDITABLE_SCRIPT)
          : handleSendEvaluate(handle, FOCUSED_EDITABLE_SCRIPT, signal),
        PROVIDER_TIMEOUTS.lookup,
        signal,
        'browser: type readback timed out',
      )
      const readback = afterFocus.ok ? afterFocus.value as { value?: unknown; valueLength?: unknown; sensitive?: unknown } | null : null
      if (afterFocus.ok) readbackVerified = verifyTypeReadback(focused as never, text, readback)
      if (readback?.sensitive !== true && typeof readback?.value === 'string') {
        actualValue = readback.value
        if (readbackVerified === false && focused?.sensitive !== true) readbackMismatch = classifyReadbackMismatch(expectedTypeValue(focused as never, text), readback.value)
      }
    } catch (error) { readbackVerified = undefined }
    // Store the full text so replay re-issues the same input; the history
    // tool truncates long values when rendering.
    this.record(s, 'type', { text, ...request.keyEvents === true ? { keyEvents: true } : {}, ...hasTarget ? { target: request.target } : {} }, true)
    return { ...focused?.sensitive === true ? { sensitive: true } : {}, ...readbackVerified !== undefined ? { readbackVerified } : {}, ...readbackMismatch !== undefined ? { readbackMismatch } : {}, ...actualValue !== undefined ? { actualValue } : {} }
  }
  /** Scroll the page: by deltas, to a selector, or to top/bottom. */
  protected async scroll(session: BrowserSessionId, request: BrowserScrollRequest, signal?: AbortSignal): Promise<void> {
    const s = this.session(session)
    const tab = this.activeTab(s)
    signal?.throwIfAborted()
    const selector = request.selector ?? ''
    const script = `(() => {${DEEP_DOM_SOURCE}
      const sel = ${JSON.stringify(selector)}
      if (sel !== '') {
        const el = __dshQuery(sel)
        if (!el) return { ok: false, reason: 'selector not found' }
        el.scrollIntoView({ behavior: 'instant', block: 'center' })
        return { ok: true }
      }
      if (${request.toTop === true}) { window.scrollTo(0, 0); return { ok: true } }
      if (${request.toBottom === true}) { window.scrollTo(0, document.body.scrollHeight); return { ok: true } }
      window.scrollBy({ top: ${request.deltaY ?? 0}, left: ${request.deltaX ?? 0} })
      return { ok: true }
    })()`
    const timeoutMs = PROVIDER_TIMEOUTS.action
    // Programmatic scrolling emits a trusted scroll event too; mark it as agent input before
    // evaluation so the shared-control probe does not mistake it for a person touching the page.
    await this.markAgentInput(tab.handle, 'mouse', signal)
    signal?.throwIfAborted()
    const result = await withTimeout(
      handleSendEvaluate(tab.handle, script),
      timeoutMs,
      signal,
      `browser: scroll timed out after ${timeoutMs}ms`,
      timedOut => { this.interrupt(tab.handle, timedOut) },
    )
    if (!result.ok) throw new BrowserError(`browser: scroll failed: ${result.exception}`, 'BROWSER_SCROLL_FAILED')
    const value = result.value as { ok?: boolean; reason?: string }
    if (value.ok !== true) throw new BrowserError(`browser: scroll failed: ${value.reason ?? 'unknown'}`, 'BROWSER_SCROLL_FAILED')
    this.record(s, 'scroll', { ...request }, true)
  }
  /** Press one named key (Enter/Tab/arrows/…) via CDP key events. */
  protected async key(session: BrowserSessionId, request: BrowserKeyRequest, signal?: AbortSignal): Promise<void> {
    const s = this.session(session)
    signal?.throwIfAborted()
    const spec = KEY_SPECS[request.key]
    if (spec === undefined) {
      throw new BrowserError(`browser: unsupported key "${request.key}" (supported: ${BROWSER_KEY_NAMES.join(', ')})`, 'BROWSER_KEY_UNSUPPORTED')
    }
    const params = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk, ...spec.text !== undefined ? { text: spec.text } : {} }
    const timeoutMs = PROVIDER_TIMEOUTS.action
    // Key input must use the currently presented view, not a pre-switch handle.
    const handle = await this.present(s, signal)
    // Focus the SAME view the key is dispatched to; focusing the pre-switch handle would
    // grant web focus to a page that then receives nothing.
    await this.focusView(handle)
    const release = (): Promise<Record<string, unknown>> =>
      handle.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...params })
    try {
      await this.markAgentInput(handle, 'key', signal)
      signal?.throwIfAborted()
      await withTimeout(handle.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...params }), timeoutMs, signal, `browser: key press timed out after ${timeoutMs}ms`)
    } catch (error) {
      // The press may still land late; release best-effort so the key is
      // never left in a stuck pressed state.
      void release().catch(() => {})
      throw new BrowserError(`browser: key "${request.key}" failed: ${String(error)}`, 'BROWSER_KEY_FAILED', { cause: error })
    }
    try {
      await withTimeout(release(), timeoutMs, signal, `browser: key release timed out after ${timeoutMs}ms`)
    } catch (error) {
      // The press already landed; retry the release before surfacing.
      void release().catch(() => {})
      throw new BrowserError(`browser: key "${request.key}" failed: ${String(error)}`, 'BROWSER_KEY_FAILED', { cause: error })
    }
    this.record(s, 'key', { key: request.key }, true)
  }
  /**
   * Fill a form's fields in one batch. Runs one page-context script that
   * resolves each field (selector, or name/label/placeholder among visible
   * controls), sets its value with the native prototype setter (React/Vue
   * controlled inputs included) plus input/change events, handles
   * select/checkbox/radio/contenteditable, and optionally submits the form.
   */
  protected async fillForm(session: BrowserSessionId, request: BrowserFillRequest, signal?: AbortSignal): Promise<BrowserFillResult> {
    const s = this.session(session)
    const tab = this.activeTab(s)
    signal?.throwIfAborted()
    const submitFlag = request.submit === true
    const script = fillFormScript(request)
    const timeoutMs = request.timeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS
    const result = await withTimeout(
      handleSendEvaluate(tab.handle, script),
      timeoutMs,
      signal,
      `browser: fillForm timed out after ${timeoutMs}ms`,
      timedOut => { this.interrupt(tab.handle, timedOut) },
    )
    if (!result.ok) {
      throw new BrowserError(`browser: fillForm evaluation failed: ${result.exception}`, 'BROWSER_FILL_FAILED')
    }
    const value = result.value as BrowserFillResult
    // Contenteditable rows come back prepared but unfilled: rich-text editors reconcile
    // trusted input only, so each is filled through the CDP pipeline in document order.
    const filled = await fillContenteditableRows(this.trustedInputDeps(session, s), tab, value.fields.map(row => ({ ...row }) as Record<string, unknown>), submitFlag, value.submitted === true, timeoutMs, signal)
    const fields = filled.rows as unknown as BrowserFillResult['fields']
    const okCount = fields.filter(f => f.ok).length
    this.record(s, 'fill', { fields: request.fields.length, submit: submitFlag }, okCount === fields.length, {
      result: `${okCount}/${fields.length} fields filled${filled.submitted ? ', form submitted' : ''}`,
    })
    return { fields, submitted: filled.submitted }
  }
  /**
   * Build an in-page async IIFE that locates ONE element by css/text/xpath
   * (polling until it appears or the budget runs out) and then runs `body`
   * with `el` in scope. Shared by the target-based tools: click/type (②),
   * setValue/check/select/clear/getValue (③), and the scrape item wait.
   * A selector that fails to PARSE is reported immediately instead of being
   * polled until the budget expires — see the comment in `match`.
   */
  private buildTargetScript(spec: BrowserElementTarget, timeoutMs: number, body: string): TargetScript {
    // `by` defaults to css in-page; report the strategy that WAS used, or a
    // miss says only `{"value":"Learn more"}` and the caller cannot tell that a
    // plain label was queried as a CSS selector.
    const resolvedSpec = { ...spec, by: spec.by ?? 'css' }
    const targetScript = (sliceMs: number, last: boolean): string => `(async () => {
      ${DEEP_DOM_SOURCE}
      ${TARGET_RESOLUTION_SOURCE}
      const spec = ${JSON.stringify(resolvedSpec)}
      const timeoutMs = ${String(timeoutMs)}
      const sliceMs = ${String(sliceMs)}
      const last = ${String(last)}
      const sleep = ms => new Promise(r => setTimeout(r, ms))
      const match = () => __dshResolveTarget(spec)
      const deadline = Date.now() + sliceMs
      let el = null
      for (;;) {
        // Only a parse error escapes the poll: see the comment in match() above.
        try { el = match() } catch (error) {
          const message = String((error && error.message) || error)
          return { ok: false, error: message, errorClass: /ambiguous text target/.test(message) ? 'ambiguous' : /invalid CSS|invalid XPath/.test(message) ? 'invalid_target' : 'target_error' }
        }
        if (el !== null) break
        if (Date.now() >= deadline && !last) return { pending: true }
        if (Date.now() >= deadline) return { ok: false, error: 'not_found: element not found: ' + JSON.stringify(spec) + ' (looked for ' + timeoutMs + 'ms)', errorClass: 'not_found' }
        await sleep(100)
      }
      const __result = await (async () => {
      ${body}
      })()
      // Report the operated element's viewport center next to the script's own
      // verdict: the synthetic cursor (and any future feedback) needs the point,
      // and no individual body should have to compute it a second time. Kept
      // under a distinct key so a body that already returns x/y keeps them.
      const __rect = el.getBoundingClientRect()
      return {
        ...(typeof __result === 'object' && __result !== null ? __result : { ok: true }),
        __point: { x: Math.round(__rect.x + __rect.width / 2), y: Math.round(__rect.y + __rect.height / 2) },
      }
    })()`
    return Object.assign(targetScript, { target: resolvedSpec, body })
  }
  /** Evaluate one expression in the frame target an observation citation belongs to. */
  private async evaluateTargetExpression(tab: Tab, target: BrowserElementTarget, expression: string): Promise<BrowserExecuteResult> {
    const params = { expression, returnByValue: true, awaitPromise: true }
    let result: Record<string, unknown>
    try {
      result = target.frameTargetId === undefined
        ? await tab.handle.sendCommand('Runtime.evaluate', params)
        : await this.sendCdpFrameCommand(tab, target.frameTargetId, 'Runtime.evaluate', params)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (target.frameTargetId !== undefined && /no target|target closed|session closed|detached|not attached/i.test(message)) {
        throw new BrowserError('browser: target failed: stale_ref: frame target is no longer attached; capture a fresh snapshot/a11y', 'BROWSER_STALE_REF')
      }
      throw error
    }
    if (result.exceptionDetails !== undefined) {
      const detail = result.exceptionDetails as { text?: string; exception?: { description?: string } }
      return { ok: false, exception: detail.exception?.description ?? detail.text ?? 'unknown exception' }
    }
    return { ok: true, value: (result.result as { value?: unknown } | undefined)?.value ?? null }
  }
  /**
   * Shared evaluate wrapper for the target-based tools. Runs the in-page
   * script and returns its result object; throws a typed BrowserError on
   * evaluation failure or an in-page `{ ok: false, error }` verdict.
   */
  private async runTargetScript(
    tab: Tab,
    script: TargetScript,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    errorCode: string,
    errorLabel: string,
  ): Promise<Record<string, unknown>> {
    // Each slice polls in-page and answers only afterwards, so its outer budget must outlast it or
    // the generic timeout hides the in-page reason (selector not found / malformed).
    const deadline = Date.now() + timeoutMs
    let value: { ok?: boolean; pending?: boolean; error?: string; errorClass?: string } | undefined
    if (script.target.backendNodeId !== undefined) {
      const functionDeclaration = `async function() {
        let el = this
        if (!el || !el.isConnected) return { ok: false, error: 'stale_ref: target node is detached; capture a fresh snapshot/a11y', errorClass: 'stale_ref' }
        const __result = await (async () => {${script.body}})()
        const __rect = el.getBoundingClientRect()
        return {
          ...(typeof __result === 'object' && __result !== null ? __result : { ok: true }),
          __point: { x: Math.round(__rect.x + __rect.width / 2), y: Math.round(__rect.y + __rect.height / 2) },
        }
      }`
      try {
        const command = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => script.target.frameTargetId === undefined
          ? await tab.handle.sendCommand(method, params)
          : await this.sendCdpFrameCommand(tab, script.target.frameTargetId, method, params)
        const resolved = await withTimeout(
          command('DOM.resolveNode', { backendNodeId: script.target.backendNodeId }),
          timeoutMs,
          signal,
          `${errorLabel} timed out after ${timeoutMs}ms`,
        )
        const object = resolved.object as { objectId?: unknown } | undefined
        if (typeof object?.objectId !== 'string') throw new Error('node object unavailable')
        const called = await withTimeout(
          command('Runtime.callFunctionOn', {
            objectId: object.objectId,
            functionDeclaration,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
          }),
          timeoutMs,
          signal,
          `${errorLabel} timed out after ${timeoutMs}ms`,
        )
        if (called.exceptionDetails !== undefined) {
          const detail = called.exceptionDetails as { text?: string; exception?: { description?: string } }
          throw new BrowserError(`${errorLabel} failed: ${detail.exception?.description ?? detail.text ?? 'unknown exception'}`, errorCode)
        }
        value = (called.result as { value?: unknown } | undefined)?.value as typeof value
      } catch (error) {
        if (error instanceof BrowserError) throw error
        throw new BrowserError(`${errorLabel} failed: stale_ref: backend node or frame session is no longer available; capture a fresh snapshot/a11y`, 'BROWSER_STALE_REF')
      }
    } else do {
      const { sliceMs, last } = pagePollSlice(deadline)
      const result = await withTimeout(
        this.evaluateTargetExpression(tab, script.target, script(sliceMs, last)),
        Math.max(sliceMs, deadline - Date.now()) + TARGET_SCRIPT_GRACE_MS,
        signal,
        `${errorLabel} timed out after ${timeoutMs}ms`,
        timedOut => { this.interrupt(tab.handle, timedOut) },
      )
      if (!result.ok) throw new BrowserError(`${errorLabel} failed: ${result.exception}`, errorCode)
      value = result.value as typeof value
    } while (value?.pending === true)
    if (value?.ok !== true) {
      const failure = new BrowserError(`${errorLabel} failed: ${value?.error ?? 'unknown'}`, errorCode)
      if (typeof value?.errorClass === 'string' && value.errorClass !== '') Object.defineProperty(failure, 'errorClass', { value: value.errorClass, configurable: true })
      throw failure
    }
    return value as Record<string, unknown>
  }
  /** Set one element's value (native setter + input/change, React-friendly). */
  protected async setValue(session: BrowserSessionId, request: BrowserSetValueRequest, signal?: AbortSignal): Promise<BrowserSetValueResult> {
    const s = this.session(session)
    const tab = this.activeTab(s)
    signal?.throwIfAborted()
    const timeoutMs = request.timeoutMs ?? PROVIDER_TIMEOUTS.interaction
    const body = setValueBody(String(request.value), request.submit === true, request.append === true)
    const script = this.buildTargetScript(request.target, timeoutMs, body)
    const out = await this.runTargetScript(tab, script, timeoutMs, signal, 'BROWSER_SET_VALUE_FAILED', 'browser: setValue')
    const cursorPoint = scriptPoint(out)
    if (cursorPoint !== undefined) this.showCursor(tab.handle, cursorPoint.x, cursorPoint.y, 'click')
    if (out.cdp === true) {
      const cdp = await this.contenteditableCdpInput(session, s, tab, out, request.append === true ? 'append' : 'replace', cursorPoint, request.submit === true, timeoutMs, signal)
      this.record(s, 'setValue', { target: request.target, value: String(request.value), ...request.append === true ? { append: true } : {} }, true, { result: 'contenteditable' })
      return {
        method: 'contenteditable',
        value: typeof cdp.text === 'string' ? cdp.text : '',
        ...typeof cdp.verified === 'boolean' ? { readbackVerified: cdp.verified } : {},
        ...cdp.verified === false && typeof cdp.text === 'string' ? { readbackMismatch: classifyReadbackMismatch(request.append === true ? String(out.before ?? '') + String(request.value) : String(request.value), cdp.text) } : {},
        inputType: 'contenteditable',
        ...typeof cdp.submitted === 'boolean' ? { submitted: cdp.submitted } : {},
      }
    }
    const sensitive = out.sensitive === true
    this.record(s, 'setValue', { target: request.target, value: String(request.value), ...request.append === true ? { append: true } : {} }, true, { result: out.method as string, ...sensitive ? { sensitive: true } : {} })
    return {
      method: out.method as string,
      value: sensitive ? `<${String(request.value).length} characters, hidden>` : out.value as string,
      ...typeof out.readbackVerified === 'boolean' ? { readbackVerified: out.readbackVerified } : {},
      ...typeof out.readbackMismatch === 'string' ? { readbackMismatch: out.readbackMismatch } : {},
      ...typeof out.inputType === 'string' ? { inputType: out.inputType } : {},
      ...typeof out.submitted === 'boolean' ? { submitted: out.submitted } : {},
      ...sensitive ? { sensitive: true } : {},
    }
  }
  /** Check or uncheck one checkbox/radio. */
  protected async check(session: BrowserSessionId, request: BrowserCheckRequest, signal?: AbortSignal): Promise<{ readonly checked: boolean }> {
    const s = this.session(session)
    const tab = this.activeTab(s)
    signal?.throwIfAborted()
    const timeoutMs = request.timeoutMs ?? PROVIDER_TIMEOUTS.interaction
    const want = request.checked ?? true
    const body = `
      const want = ${String(want)}
      const type = (el.type || '').toLowerCase()
      if (type === 'checkbox') {
        if (el.checked !== want) el.click()
        return { ok: true, checked: el.checked }
      }
      if (type === 'radio') {
        if (want) { if (!el.checked) el.click() } else if (el.checked) { el.checked = false; for (const eventType of ['input', 'change']) el.dispatchEvent(new Event(eventType, { bubbles: true })) }
        return { ok: true, checked: el.checked }
      }
      return { ok: false, error: 'element is not a checkbox or radio (' + el.tagName + ')' }
    `
    const script = this.buildTargetScript(request.target, timeoutMs, body)
    const out = await this.runTargetScript(tab, script, timeoutMs, signal, 'BROWSER_CHECK_FAILED', 'browser: check')
    const cursorPoint = scriptPoint(out)
    if (cursorPoint !== undefined) this.showCursor(tab.handle, cursorPoint.x, cursorPoint.y, 'click')
    this.record(s, 'check', { target: request.target, checked: want }, true)
    return { checked: out.checked === true }
  }
  /** Select one option of a <select>, by value, visible text, or index. */
  protected async selectOption(session: BrowserSessionId, request: BrowserSelectRequest, signal?: AbortSignal): Promise<BrowserSelectResult> {
    const s = this.session(session)
    const tab = this.activeTab(s)
    signal?.throwIfAborted()
    const timeoutMs = request.timeoutMs ?? PROVIDER_TIMEOUTS.interaction
    const body = `
      if (el.tagName !== 'SELECT') return { ok: false, error: 'element is not a <select> (' + el.tagName + ')' }
      const optionValue = ${JSON.stringify(request.optionValue ?? null)}
      const optionText = ${JSON.stringify(request.optionText ?? null)}
      const optionIndex = ${String(request.optionIndex ?? -1)}
      let opt = null
      if (optionValue !== null) opt = [...el.options].find(o => o.value === optionValue)
      if (!opt && optionText !== null) opt = [...el.options].find(o => (o.textContent || '').trim() === optionText)
      if (!opt && optionIndex >= 0) opt = el.options[optionIndex] ?? null
      if (!opt) return { ok: false, error: 'option not found' }
      for (const option of el.options) option.selected = false
      opt.selected = true
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true, value: opt.value, text: (opt.textContent || '').trim() }
    `
    const script = this.buildTargetScript(request.target, timeoutMs, body)
    const out = await this.runTargetScript(tab, script, timeoutMs, signal, 'BROWSER_SELECT_FAILED', 'browser: select')
    const cursorPoint = scriptPoint(out)
    if (cursorPoint !== undefined) this.showCursor(tab.handle, cursorPoint.x, cursorPoint.y, 'click')
    this.record(s, 'select', { target: request.target, optionValue: request.optionValue ?? null, optionText: request.optionText ?? null, optionIndex: request.optionIndex ?? null }, true)
    return { value: out.value as string, text: out.text as string }
  }
  /** Clear one input/textarea/contenteditable (or uncheck a checkbox/radio). */
  protected async clearField(session: BrowserSessionId, request: BrowserClearRequest, signal?: AbortSignal): Promise<import('../browser/types.ts').BrowserClearResult> {
    const s = this.session(session)
    const tab = this.activeTab(s)
    signal?.throwIfAborted()
    const timeoutMs = request.timeoutMs ?? PROVIDER_TIMEOUTS.interaction
    const body = `
      ${CONTENTEDITABLE_PREPARE_SOURCE}
      const setNative = (el, proto) => {
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        if (setter) setter.call(el, '')
        else el.value = ''
      }
      let method = 'input'
      if (el.isContentEditable) {
        // Rich-text editors reconcile trusted input only; clearing mutates nothing in-page and
        // the provider's Select-All + Backspace pipeline does it through real key input.
        const prepare = __dshPrepareContenteditable(el, false)
        return { ok: true, method: 'contenteditable', cdp: true, token: prepare.token, focused: prepare.focused, mac: prepare.mac, before: prepare.before, scoped: prepare.scoped, inputType: 'contenteditable' }
      }
      if (el.tagName === 'TEXTAREA') {
        method = 'textarea'; setNative(el, HTMLTextAreaElement.prototype)
        el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }))
      } else if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
        method = el.type
        if (el.checked) {
          if (el.type === 'radio') { el.checked = false; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })) }
          else el.click()
        }
      } else {
        setNative(el, HTMLInputElement.prototype)
        el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }))
      }
      const checkable = method === 'checkbox' || method === 'radio'
      const actual = method === 'contenteditable' ? String(el.textContent ?? '') : checkable ? String(el.checked) : String(el.value ?? '')
      const sensitive = method === 'input' && String(el.type || '').toLowerCase() === 'password'
      return { ok: true, method, ...sensitive ? {} : { actualValue: actual }, readbackVerified: checkable ? el.checked !== true : actual === '', inputType: checkable ? method : String(el.type || method) }
    `
    const script = this.buildTargetScript(request.target, timeoutMs, body)
    const out = await this.runTargetScript(tab, script, timeoutMs, signal, 'BROWSER_CLEAR_FAILED', 'browser: clear')
    const cursorPoint = scriptPoint(out)
    if (cursorPoint !== undefined) this.showCursor(tab.handle, cursorPoint.x, cursorPoint.y, 'click')
    if (out.cdp === true) {
      const cdp = await this.contenteditableCdpInput(session, s, tab, out, 'clear', cursorPoint, false, timeoutMs, signal)
      this.record(s, 'clear', { target: request.target }, true)
      return { cleared: true, method: 'contenteditable', ...typeof cdp.verified === 'boolean' ? { readbackVerified: cdp.verified } : {}, ...typeof cdp.text === 'string' ? { actualValue: cdp.text } : {}, inputType: 'contenteditable' }
    }
    this.record(s, 'clear', { target: request.target }, true)
    return { cleared: true, ...typeof out.method === 'string' ? { method: out.method } : {}, ...typeof out.readbackVerified === 'boolean' ? { readbackVerified: out.readbackVerified } : {}, ...typeof out.actualValue === 'string' ? { actualValue: out.actualValue } : {}, ...typeof out.inputType === 'string' ? { inputType: out.inputType } : {} }
  }
  /** Read one element's current value (for verification). */
  /**
   * Show the synthetic pointer on a view, unless the user switched it off. The
   * cursor is the "the agent has taken over this tab" signal, so it is painted
   * for every operation that has a landing point — including DOM-level ones that
   * move no real pointer.
   * @param handle - the view to paint into.
   * @param x - viewport x in CSS pixels.
   * @param y - viewport y in CSS pixels.
   * @param action - click pulses a ripple; move only relocates.
   * @param label - short description of the operation, shown beside the pointer.
   * @param force - paint even when the pointer is already there (a click ripple must
   *   always play; a bare move need not repeat).
   */
  private showCursor(handle: ElectronViewHandle, x: number, y: number, action: CursorAction, label?: string, force = false): Promise<void> {
    if (this.executionSource !== undefined && !this.executionSource.live().preferences.ui.virtualCursor) return Promise.resolve()
    return paintCursor(handle, x, y, action, (target, expression) => handleSendEvaluate(target, expression), label, force)
  }
  /** Best-effort bounded wait for the click cursor paint before pointer dispatch. */
  private async showCursorSettled(handle: ElectronViewHandle, x: number, y: number, action: CursorAction, label?: string, force = false): Promise<void> {
    if (this.executionSource !== undefined && !this.executionSource.live().preferences.ui.virtualCursor) return
    const pending = this.showCursor(handle, x, y, action, label, force)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        pending,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, 250)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
