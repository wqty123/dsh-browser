/**
 * Trusted-input pipelines shared by the interaction tools. Extracted from the provider so
 * each piece of input policy (presentation barrier, agent-input marking, cross-tab dispatch
 * refusal) is written once against a small dependency surface instead of the provider class.
 * @module dsh-browser/browser-electron/provider-trusted-input
 */
import { DEFAULT_OPERATION_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
import type { BrowserClickSequenceRequest, BrowserClickSequenceResult } from '../browser/types.ts'
import { BrowserError } from '../browser/types.ts'
import { PROVIDER_TIMEOUTS, withTimeout, handleSendEvaluate, type ElectronViewHandle, type Tab, type CdpMouseParams, type CdpInsertTextParams } from './provider-core.ts'
import { contenteditableReadbackScript, contenteditablePointScript, editableTextMatches, normalizeEditableText } from './contenteditable-cdp.ts'
import { classifyReadbackMismatch } from './readback-classification.ts'

/** The provider operations every trusted-input pipeline is allowed to lean on. */
export interface TrustedInputDeps {
  readonly present: (signal?: AbortSignal) => Promise<ElectronViewHandle>
  readonly focusView: (handle: ElectronViewHandle) => Promise<void>
  readonly markAgentInput: (handle: ElectronViewHandle, kind: 'mouse' | 'key', signal?: AbortSignal) => Promise<void>
  readonly assertSameView: (locateHandle: ElectronViewHandle, liveHandle: ElectronViewHandle) => void
  readonly nonVisual: () => boolean
}

/** The result of one contenteditable pipeline run. */
export interface ContenteditableInputResult {
  readonly text?: string
  readonly verified?: boolean
  readonly submitted?: boolean
  readonly hostLost?: boolean
}

/** Frame-scoped evaluation and coordinate conversion for a contenteditable inside an OOPIF. */
export interface ContenteditableInputFrame {
  readonly evaluate?: (script: string) => Promise<{ ok: boolean; value?: unknown; exception?: string }>
  readonly topPoint?: (point: { x: number; y: number }) => Promise<{ x: number; y: number }>
  readonly forceActivationClick?: boolean
}

/**
 * Drive trusted CDP input into a prepared contenteditable editing host. Never touches the
 * DOM from page script: focus falls back to a real click, clearing goes through Select-All +
 * Backspace (retried once as Select-All + Delete when a multi-block editor keeps residue),
 * text is inserted with Input.insertText line by line, and lines are joined by Shift+Enter —
 * never bare Enter, which SUBMITS chat composers (Slack/Discord/WeChat) mid-input, while a
 * soft break is a faithful newline in document editors. The readback waits out one frame so
 * async framework reverts are seen rather than reported as success.
 */
export async function runContenteditableCdpInput(
  deps: TrustedInputDeps,
  tab: Tab,
  prep: { token?: unknown; focused?: unknown; mac?: unknown; before?: unknown; insert?: unknown; scoped?: unknown },
  mode: 'replace' | 'append' | 'clear',
  point: { x: number; y: number } | undefined,
  submit: boolean,
  timeoutMs: number,
  signal?: AbortSignal,
  frame: ContenteditableInputFrame = {},
): Promise<ContenteditableInputResult> {
  const token = String(prep.token ?? '')
  if (token === '') throw new BrowserError('browser: contenteditable preparation did not stamp the editing host', 'BROWSER_SET_VALUE_FAILED')
  const insert = mode === 'clear' ? '' : String(prep.insert ?? '')
  const handle = await deps.present(signal)
  deps.assertSameView(tab.handle, handle)
  await deps.focusView(handle)
  const keyEvent = async (params: Record<string, unknown>, label: string): Promise<void> => {
    await deps.markAgentInput(handle, 'key', signal)
    signal?.throwIfAborted()
    await withTimeout(handle.sendCommand('Input.dispatchKeyEvent', params), timeoutMs, signal, `browser: contenteditable ${label} timed out after ${timeoutMs}ms`)
  }
  const press = async (key: string, code: string, vk: number, modifiers: number, extra: Record<string, unknown>, label: string): Promise<void> => {
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers, ...extra }
    await keyEvent({ type: 'keyDown', ...base }, label)
    try {
      await keyEvent({ type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }, `${label} release`)
    } catch {
      void handle.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }).catch(() => {})
    }
  }
  const modifierKey = prep.mac === true ? 4 : 2
  const selectAll = async (): Promise<void> => {
    // `commands` makes Chromium run the native editing command on the keyDown itself, which
    // is reliable across platforms whose contenteditable key bindings differ.
    await press('a', 'KeyA', 65, modifierKey, { commands: ['selectAll'] }, 'select-all')
  }
  const evaluate = async (script: string, label: string): Promise<{ ok: boolean; value?: unknown; exception?: string }> => {
    // One loose result shape: the CDP reply is a discriminated union while a frame-local
    // evaluate answers the untyped shape; annotating here keeps the two branches assignable.
    const pending: Promise<{ ok: boolean; value?: unknown; exception?: string }> = frame.evaluate === undefined
      ? handleSendEvaluate(handle, script, signal)
      : frame.evaluate(script)
    return await withTimeout(pending, PROVIDER_TIMEOUTS.interaction, signal, `browser: contenteditable ${label} timed out`)
  }
  const readback = async (unstamp: boolean, expected?: string): Promise<{ ok: boolean; text?: string; matches?: boolean; submitted?: boolean; error?: string }> => {
    const script = contenteditableReadbackScript(token, { unstamp, ...(submit && unstamp ? { submit: true } : {}), ...expected !== undefined ? { expected } : {} })
    const result = await evaluate(script, 'readback')
    if (!result.ok) return { ok: false, error: result.exception }
    return result.value as { ok: boolean; text?: string; empty?: boolean; matches?: boolean; submitted?: boolean; error?: string }
  }
  // Editors that ignore programmatic focus (Slate/ProseMirror install their selection on real
  // pointer input) get one trusted click at the host's center before any key input. An OOPIF
  // always needs it because JavaScript focus inside the child does not move browser input focus.
  const scopedReselect = prep.scoped === true && mode !== 'append'
  const needsActivationClick = prep.focused !== true || frame.forceActivationClick === true
  let localPoint = point
  if (needsActivationClick && localPoint !== undefined) {
    const checked = await evaluate(contenteditablePointScript(token, scopedReselect, true), 'activation point check')
    if (!checked.ok) throw new Error(`browser: contenteditable activation point could not be verified: ${checked.exception ?? 'evaluation failed'}`)
    const visible = checked.value as { ok?: boolean; x?: number; y?: number; error?: string } | undefined
    if (visible?.ok !== true) throw new Error(`browser: contenteditable activation click refused: ${visible?.error ?? 'editor host unavailable'}`)
    if (Number.isFinite(visible.x) && Number.isFinite(visible.y)) localPoint = { x: Number(visible.x), y: Number(visible.y) }
  }
  const clickPoint = localPoint !== undefined && frame.topPoint !== undefined ? await frame.topPoint(localPoint) : localPoint
  if (needsActivationClick && clickPoint !== undefined) {
    await deps.markAgentInput(handle, 'mouse', signal)
    signal?.throwIfAborted()
    const mouse = (params: CdpMouseParams) => withTimeout(handle.sendCommand('Input.dispatchMouseEvent', { ...params }), timeoutMs, signal, 'browser: contenteditable focus click timed out')
    await mouse({ type: 'mouseMoved', x: clickPoint.x, y: clickPoint.y, buttons: 0 })
    await mouse({ type: 'mousePressed', x: clickPoint.x, y: clickPoint.y, button: 'left', buttons: 1, clickCount: 1 })
    await mouse({ type: 'mouseReleased', x: clickPoint.x, y: clickPoint.y, button: 'left', buttons: 0, clickCount: 1 })
    // Whatever the click hit now holds focus: when that is not inside the host (an overlapping
    // control, an embedded input, a frame-local point that missed the editor entirely) every
    // following keystroke would land there, so the write fails before the first key instead.
    // For scoped rows the same script also re-applies the covering selection the click collapsed.
    const verified = await evaluate(contenteditablePointScript(token, scopedReselect), 'focus verification').catch(() => undefined)
    const landing = verified?.ok === true ? verified.value as { ok?: boolean; focused?: boolean; error?: string } : undefined
    if (landing?.ok !== true && scopedReselect) throw new Error(`browser: contenteditable scope lost before input${typeof landing?.error === 'string' ? ` (${landing.error})` : ''}`)
    // The write continues only when focus verifiably sits inside the editor AFTER the script's
    // refocus and reselection: a host the click removed, an overlapping control the click hit,
    // or an embedded input that kept focus through the refocus would otherwise receive the
    // Select-All/Backspace/replacement keystrokes itself.
    const afterState = (landing as { afterState?: string } | undefined)?.afterState
    if (landing?.ok !== true || afterState !== 'inside') {
      throw new Error(`browser: contenteditable activation click did not land inside the editor${typeof afterState === 'string' ? ` (focus ${afterState})` : ''}`)
    }
  }
  // A child-scoped target already carries an in-page selection over exactly its own contents;
  // insertText replaces a non-collapsed selection atomically (one beforeinput), which keeps
  // the block structure intact where a delete-then-insert would merge sibling paragraphs.
  const replaceSelectionAtomically = prep.scoped === true && mode === 'replace' && insert !== ''
  if (mode !== 'append' && !replaceSelectionAtomically) {
    let scopedEmpty = false
    if (prep.scoped === true) {
      const before = await readback(false)
      scopedEmpty = before.ok === true && (before as { empty?: boolean }).empty === true
    }
    if (prep.scoped !== true) await selectAll()
    if (!scopedEmpty) await press('Backspace', 'Backspace', 8, 0, {}, 'clear backspace')
    // A multi-block Slate/ProseMirror document can survive the first Backspace with the
    // selection merely collapsed; retry once as Select-All + Delete before inserting.
    const mid = await readback(false)
    if (mid.ok && typeof mid.text === 'string' && mid.text !== '' && prep.scoped !== true) {
      await selectAll()
      await press('Delete', 'Delete', 46, 0, {}, 'clear delete')
    }
  } else if (mode === 'append') {
    // Use Chromium's native editing command: Cmd+End on macOS can scroll without moving the
    // contenteditable caret to the document end.
    await press('End', 'End', 35, modifierKey, { commands: ['moveToEndOfDocument'] }, 'append caret-to-end')
  }
  if (insert !== '') {
    const lines = insert.split(/\r\n|\r|\n/u)
    for (const [index, line] of lines.entries()) {
      signal?.throwIfAborted()
      if (line !== '') {
        await deps.markAgentInput(handle, 'key', signal)
        await withTimeout(handle.sendCommand('Input.insertText', { text: line } satisfies CdpInsertTextParams), timeoutMs, signal, `browser: contenteditable insert timed out after ${timeoutMs}ms`)
      }
      if (index < lines.length - 1) await press('Enter', 'Enter', 13, 8, { text: '\r', unmodifiedText: '\r' }, 'line break')
    }
  }
  const expected = mode === 'clear' ? '' : mode === 'append' ? normalizeEditableText(String(prep.before ?? '') + insert) : normalizeEditableText(insert)
  const final = await readback(true, expected)
  if (!final.ok) return { verified: undefined, hostLost: true }
  return { text: final.text, verified: final.matches ?? (typeof final.text === 'string' ? editableTextMatches(final.text, expected) : undefined), ...typeof final.submitted === 'boolean' ? { submitted: final.submitted } : {} }
}

/**
 * Fill the prepared contenteditable rows of a fillForm batch through the trusted pipeline in
 * document order. The batch script fills every other control in-page; these rows come back
 * stamped but unfilled because editors reconcile trusted input only. Submitting rides the
 * last contenteditable row's readback, and only once every other row verified.
 */
export async function fillContenteditableRows(
  deps: TrustedInputDeps,
  tab: Tab,
  rows: Array<Record<string, unknown>>,
  submitFlag: boolean,
  submitted: boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ rows: Array<Record<string, unknown>>; submitted: boolean }> {
  let formSubmitted = submitted
  for (const [index, row] of rows.entries()) {
    if (row.cdp !== true) continue
    const lastCdp = !rows.slice(index + 1).some(later => later.cdp === true)
    const complete = (entry: Record<string, unknown>) => entry.ok === true && (entry as { readbackVerified?: boolean }).readbackVerified !== false
    const othersComplete = rows.every((other, at) => at === index || other.cdp === true || complete(other))
    const priorCdpComplete = rows.slice(0, index).every(other => other.cdp !== true || complete(other))
    const wantSubmit = submitFlag && lastCdp && !formSubmitted && othersComplete && priorCdpComplete
    // The batch prepared every field before any input ran, so the captured point predates the
    // scrolling of every later prepare; re-resolve the host's center against the live layout.
    let point = Number.isFinite(Number(row.x)) && Number.isFinite(Number(row.y)) ? { x: Number(row.x), y: Number(row.y) } : undefined
    if (typeof row.token === 'string' && row.token !== '') {
      const handle = await deps.present(signal)
      const fresh = await withTimeout(handleSendEvaluate(handle, contenteditablePointScript(row.token, row.scoped === true), signal), PROVIDER_TIMEOUTS.interaction, signal, 'browser: contenteditable point refresh timed out').catch(() => undefined)
      const value = fresh?.ok === true ? fresh.value as { ok?: boolean; x?: number; y?: number; focused?: boolean; error?: string } : undefined
      if (fresh?.ok === true && value?.ok !== true && row.scoped === true) {
        // The target was re-rendered away before this row's turn; typing would land in a
        // sibling, so the row fails honestly instead.
        rows[index] = { ok: false, error: `contenteditable scope lost before input${typeof value?.error === 'string' ? ` (${value.error})` : ''}`, target: row.target }
        continue
      }
      if (value?.ok === true && Number.isFinite(value.x) && Number.isFinite(value.y)) point = { x: Number(value.x), y: Number(value.y) }
      // The prepare-time focus answer is the genuine pre-activation signal; the live answer the
      // point script also returns is not used here because every prepare has already focused its
      // host programmatically, which the live check cannot tell apart from real activation.
    }
    try {
      const cdp = await runContenteditableCdpInput(deps, tab, row, 'replace', point, wantSubmit, timeoutMs, signal)
      const { cdp: _cdp, token: _token, focused: _focused, mac: _mac, before: _before, insert: _insert, x: _x, y: _y, ...rest } = row
      rows[index] = {
        ...rest,
        ...typeof cdp.verified === 'boolean' ? { readbackVerified: cdp.verified } : {},
        ...typeof cdp.text === 'string' ? { actualValue: cdp.text } : {},
        ...cdp.verified === false && typeof cdp.text === 'string' ? { readbackMismatch: classifyReadbackMismatch(String(row.insert ?? ''), cdp.text) } : {},
      }
      if (cdp.submitted === true) formSubmitted = true
    } catch (error) {
      rows[index] = { ok: false, error: String(error instanceof Error ? error.message : error), target: row.target }
    }
  }
  return { rows, submitted: formSubmitted }
}

/**
 * Click many points in order, once.
 *
 * The same wire sequence as a single click, looped — only the round-trip count changes.
 * Presenting happens ONCE: the display-surface barrier is per view, not per press, and paying
 * it for every point is what made an 86-cell board expensive.
 *
 * Stops at the first point that fails and reports where: a run that pressed through a page
 * which had navigated or lost its surface would fill the wrong cells and still answer success.
 */
export async function runClickSequence(
  deps: TrustedInputDeps,
  request: BrowserClickSequenceRequest,
  signal?: AbortSignal,
): Promise<BrowserClickSequenceResult> {
  const points = Array.isArray(request.points) ? request.points : []
  if (points.length === 0) return { clicked: 0 }
  if (deps.nonVisual()) {
    throw new BrowserError(
      'browser: the configured non-visual strategy refuses coordinate clicks — pass a semantic target instead.',
      'BROWSER_NON_VISUAL_COORDINATES',
    )
  }
  // One barrier for the whole run: cheap, and it is the view that needs a surface, not each press.
  const handle = await deps.present(signal)
  const timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS
  // 40 ms avoids both dropped presses and accidental double-click grouping.
  const gap = typeof request.intervalMs === 'number' && request.intervalMs >= 0 ? request.intervalMs : 40
  const send = async (params: Record<string, unknown>, label: string): Promise<unknown> => {
    await deps.markAgentInput(handle, 'mouse', signal)
    signal?.throwIfAborted()
    return withTimeout(
      handle.sendCommand('Input.dispatchMouseEvent', params),
      timeoutMs,
      signal,
      `browser: click sequence ${label} timed out after ${timeoutMs}ms`,
    )
  }
  let clicked = 0
  for (const [index, point] of points.entries()) {
    signal?.throwIfAborted()
    const x = Number(point?.x)
    const y = Number(point?.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { clicked, failedAt: index, error: `point ${index} has no finite x/y` }
    }
    try {
      // Move first: Chromium otherwise presses the stale/absent hover target.
      await send({ type: 'mouseMoved', x, y, buttons: 0 } satisfies CdpMouseParams, 'move')
      await send({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 } satisfies CdpMouseParams, 'press')
      await send({ type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 } satisfies CdpMouseParams, 'release')
      clicked += 1
    } catch (error) {
      // Best-effort release so a failed press cannot leave the button stuck down.
      void handle
        .sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
        .catch(() => {})
      return { clicked, failedAt: index, error: String(error instanceof Error ? error.message : error) }
    }
    if (index < points.length - 1 && gap > 0) await new Promise(resolve => setTimeout(resolve, gap))
  }
  return { clicked }
}

/** Compare a bounded editable readback with the requested text without exposing password values. */
export function verifyTypeReadback(before: { value?: unknown; valueLength?: unknown; sensitive?: unknown; selectionStart?: unknown; selectionEnd?: unknown } | null, text: string, after: { value?: unknown; valueLength?: unknown; sensitive?: unknown } | null): boolean | undefined {
  if (after === null || typeof after !== 'object') return undefined
  const beforeLength = Number(before?.valueLength ?? 0)
  const afterLength = Number(after.valueLength ?? NaN)
  if (!Number.isFinite(afterLength)) return undefined
  if (after.sensitive === true || before?.sensitive === true) return afterLength === beforeLength + text.length || afterLength === text.length
  if (typeof after.value !== 'string') return undefined
  const afterValue = after.value
  const beforeValue = typeof before?.value === 'string' ? before.value : ''
  if (afterValue === beforeValue && text !== '') return false
  if (!afterValue.includes(text)) return false
  // Typing replaces the focused selection: the expected result is the before value with the
  // selected range swapped for the typed text, which neither pure insertion nor whole-value
  // equality captures.
  const selectionStart = Number(before?.selectionStart)
  const selectionEnd = Number(before?.selectionEnd)
  if (Number.isInteger(selectionStart) && Number.isInteger(selectionEnd) && selectionStart >= 0 && selectionEnd >= selectionStart) {
    return afterValue === beforeValue.slice(0, selectionStart) + text + beforeValue.slice(selectionEnd)
  }
  return afterLength === beforeLength + text.length || afterValue === text
}

/** The before value with the focused selection replaced by the typed text. */
export function expectedTypeValue(before: { value?: unknown; selectionStart?: unknown; selectionEnd?: unknown } | null, text: string): string {
  const beforeValue = typeof before?.value === 'string' ? before.value : ''
  const selectionStart = Number(before?.selectionStart)
  const selectionEnd = Number(before?.selectionEnd)
  if (Number.isInteger(selectionStart) && Number.isInteger(selectionEnd) && selectionStart >= 0 && selectionEnd >= selectionStart) return beforeValue.slice(0, selectionStart) + text + beforeValue.slice(selectionEnd)
  return beforeValue + text
}
