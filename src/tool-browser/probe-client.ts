/**
 * Page-side probe client: fingerprints, observed effects, the installed probe, polling, and checks.
 * @module dsh-browser/tool-browser/probe-client
 */

import type { Context } from '@deepseek-ai/cordis'
import type { JsonValue } from './download-handoff.ts'
import { CURSOR_ID } from '../browser/page-overlay.ts'
import type { BrowserSessionId, BrowserPageOperationRequest, BrowserProbeMethod } from '../browser/types.ts'
import { isDocumentSwapRace } from '../browser/document-swap.ts'

export const effectProperties = {
  ok: { type: 'boolean' as const, required: true as const, description: 'Whether the requested operation itself succeeded. For mutating tools this is the mutation; task-level outcome remains separate.' },
  action: { type: 'string' as const, description: 'Canonical action name that produced this receipt.' },
  target: { type: 'json' as const, description: 'Bounded evidence about the resolved target; never secret input values.' },
  verified: { type: 'boolean' as const, description: 'Whether a visible change was observed. Absent when it could not be checked.' },
  dispatch: { type: 'string' as const, description: 'Dispatch status; dispatch=ok does not mean the task-level outcome succeeded.' },
  pageChanged: { type: 'boolean' as const, description: 'Whether the page fingerprint changed.' },
  navigated: { type: 'boolean' as const, description: 'Whether the page URL changed.' },
  url: { type: 'string' as const, description: 'Current URL with credentials, fragment and query values redacted.' },
  outcome: { type: 'string' as const, description: 'Task outcome evidence; usually unknown until observed or verified.' },
  next: { type: 'string' as const, description: 'Machine-readable next step hint.' },
  note: { type: 'string' as const, description: 'Why the effect is uncertain.' },
  overlay: {
    type: 'object' as const,
    additionalProperties: false,
    description: 'A portal overlay (listbox/menu/dialog) opened by the action, detached from the trigger subtree. Its items are cited by fresh refs that are immediately valid click targets, so the option can be chosen on the very next call without re-snapshotting.',
    properties: {
      role: { type: 'string' as const, required: true as const },
      itemCount: { type: 'number' as const, required: true as const },
      truncated: { type: 'boolean' as const, required: true as const },
      refs: {
        type: 'array' as const,
        required: true as const,
        items: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            ref: { type: 'number' as const, required: true as const },
            label: { type: 'string' as const, required: true as const },
            kind: { type: 'string' as const, required: true as const },
          },
        },
      },
    },
  },
  state: {
    type: 'object' as const,
    additionalProperties: false,
    description: 'Compact post-action observation: up to 8 new/changed actionable refs with kind/label/selector evidence. Present only when the page observably changed and a fresh snapshot succeeded.',
    properties: {
      refs: {
        type: 'array' as const,
        required: true as const,
        items: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            ref: { type: 'number' as const, required: true as const, description: 'Fresh actionable snapshot ref, immediately valid as a later target.ref.' },
            kind: { type: 'string' as const, required: true as const },
            label: { type: 'string' as const, required: true as const },
            change: { type: 'string' as const, required: true as const, enum: ['new', 'changed'] },
            selector: { type: 'string' as const },
            frame: { type: 'boolean' as const },
          },
        },
      },
      truncated: { type: 'boolean' as const, required: true as const, description: 'True when the snapshot or the 8-ref compact diff omitted further evidence.' },
    },
  },
}

function fingerprintUrl(fingerprint: string | undefined): string | undefined {
  if (fingerprint === undefined) return undefined
  try {
    const parsed = JSON.parse(fingerprint) as unknown
    return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : undefined
  } catch { return undefined }
}

export function receiptUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, '[redacted]')
    return url.toString()
  } catch { return value }
}

export async function pageFingerprint(browser: NonNullable<Context['browser']>, session: BrowserSessionId): Promise<string | undefined> {
  try {
    const result = await browser.execute(session, {
      script: `(() => {
        const a = document.activeElement
        const b = document.body
        const c = typeof document.getElementById === 'function' ? document.getElementById(${JSON.stringify(CURSOR_ID)}) : null
        const own = b && c && c.parentNode === b ? c : null
        return JSON.stringify([
          location.href, document.title,
          a ? [a.tagName, a.id || a.getAttribute('name') || a.className || '',
            typeof a.value === 'string' ? a.value.length : null, a.checked, a.selectedIndex,
            a.selectionStart, a.selectionEnd, a.scrollLeft, a.scrollTop] : null,
          window.scrollX, window.scrollY,
          b ? b.childElementCount - (own ? 1 : 0) : 0,
          b ? b.innerHTML.length - (own ? own.outerHTML.length : 0) : 0,
        ])
      })()`,
      trustedInternal: true,
    })
    return result.ok && typeof result.value === 'string' ? result.value : undefined
  } catch {
    return undefined
  }
}

/** Shared receipt for browser mutations that have no meaningful page fingerprint diff. */
export function mutationReceipt(action: string, target: JsonValue, ok = true): { ok: boolean; action: string; target: JsonValue; dispatch: string; outcome: string; next: string } {
  return {
    ok,
    action,
    target,
    dispatch: ok ? 'ok' : 'failed',
    outcome: 'unknown',
    next: ok ? 'continue' : 're-observe-or-change-target',
  }
}

export async function observedEffect(browser: NonNullable<Context['browser']>, session: BrowserSessionId, before: string | undefined, receipt?: { ok?: boolean; action?: string; target?: JsonValue }): Promise<{ ok: boolean; verified?: boolean; dispatch?: string; pageChanged?: boolean; navigated?: boolean; url?: string; outcome?: string; next?: string; note?: string; action?: string; target?: JsonValue }> {
  const ok = receipt?.ok !== false
  const after = await pageFingerprint(browser, session)
  if (before === undefined || after === undefined) return { ...receipt, ok, dispatch: ok ? 'ok' : 'failed', outcome: 'unknown', next: ok ? 'observe' : 're-observe-or-change-target', note: 'The effect could not be checked.' }
  const changed = before !== after
  const beforeUrl = fingerprintUrl(before)
  const afterUrl = fingerprintUrl(after)
  let noChangeNote = 'No visible change observed; the effect is uncertain.'
  if (!changed && ok) {
    // No visible change can mean "nothing happened" or "the page is still loading its
    // response". When requests are in flight the second is likely, and repeating the action
    // double-submits; waiting for them to settle is the correct next step.
    try {
      const settled = await probeLive<{ pending?: unknown }>(browser, session, 'settle').catch(() => undefined)
      if (typeof settled?.pending === 'number' && settled.pending > 0) {
        noChangeNote = `No visible change observed, but ${settled.pending} request(s) are still in flight; wait for them to settle (wait_idle or wait_for_response) instead of repeating the action.`
      }
    } catch { /* no probe on this carrier: the plain uncertain note stands */ }
  }
  return {
    ...receipt,
    ok,
    verified: changed,
    dispatch: ok ? 'ok' : 'failed',
    pageChanged: changed,
    ...beforeUrl !== undefined && afterUrl !== undefined ? { navigated: beforeUrl !== afterUrl } : {},
    ...afterUrl !== undefined ? { url: receiptUrl(afterUrl) } : {},
    outcome: 'unknown',
    next: !ok ? 're-observe-or-change-target' : changed ? 'observe' : 're-observe-or-verify-target',
    ...changed ? {} : { note: noChangeNote },
  }
}

export function effectText(value: { verified?: boolean; note?: string; next?: string; state?: { refs?: unknown }; overlay?: { role?: unknown; itemCount?: unknown; refs?: unknown }; navigated?: boolean; url?: string }): string {
  const navigation = value.navigated === true && typeof value.url === 'string' ? ` Navigated to ${value.url}.` : ''
  const base = value.verified === true ? ` Visible change observed.${navigation} next=${value.next ?? 'observe'}` : ` ${value.note ?? 'The effect could not be checked.'}${navigation} next=${value.next ?? 'observe'}`
  const refs = Array.isArray(value.state?.refs) ? value.state.refs as Array<{ ref?: unknown; change?: unknown; kind?: unknown; label?: unknown }> : []
  const overlayRefs = Array.isArray(value.overlay?.refs) ? value.overlay.refs as Array<{ ref?: unknown; kind?: unknown; label?: unknown }> : []
  const overlayText = overlayRefs.length > 0 ? ` overlay ${String(value.overlay?.role ?? 'popup')} (${String(value.overlay?.itemCount ?? overlayRefs.length)} items) ${overlayRefs.map(row => `e${String(row.ref)} "${String(row.label ?? '').slice(0, 40)}"`).join(', ')}` : ''
  if (refs.length === 0) return base + overlayText
  return `${base}; refs ${refs.map(row => `e${String(row.ref)} ${String(row.change ?? 'new')} ${String(row.kind ?? 'element')} "${String(row.label ?? '').slice(0, 40)}"`).join(', ')}` + overlayText
}

/** Run a script in the page and return its value as text. */
export async function pageValue(browser: NonNullable<Context['browser']>, session: BrowserSessionId, script: string, signal?: AbortSignal): Promise<string> {
  const result = await browser.execute(session, { script }, signal)
  if (!result.ok) throw new Error(`page script failed: ${result.exception}`)
  const raw = result.value
  return typeof raw === 'string' ? raw : JSON.stringify(raw ?? null)
}

/** Fixed operations keep their inputs as data and preserve arbitrary-script permissions. */
export async function pageOperationValue(browser: NonNullable<Context['browser']>, session: BrowserSessionId, request: BrowserPageOperationRequest, signal?: AbortSignal): Promise<string> {
  const result = await browser.pageOperation(session, request, signal)
  if (!result.ok) throw new Error('page operation failed: ' + result.exception)
  return typeof result.value === 'string' ? result.value : JSON.stringify(result.value ?? null)
}

/** Install the fixed probe and report page failures immediately. */
export async function installProbe(browser: NonNullable<Context['browser']>, session: BrowserSessionId, signal?: AbortSignal): Promise<void> {
  await pageOperationValue(browser, session, { operation: 'install' }, signal)
}

/** One probe call, parsed. Throws when the probe is absent or the call failed. */
export async function probe<T = unknown>(
  browser: NonNullable<Context['browser']>,
  session: BrowserSessionId,
  method: BrowserProbeMethod,
  args: readonly unknown[] = [],
  signal?: AbortSignal,
): Promise<T> {
  const text = await pageOperationValue(browser, session, { operation: 'probe', method, args }, signal)
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new Error(`page probe returned unreadable JSON: ${text.slice(0, 120)}`) }
  if (parsed !== null && typeof parsed === 'object' && 'error' in (parsed as Record<string, unknown>)) {
    throw new Error(`page probe: ${String((parsed as Record<string, unknown>).error)}`)
  }
  return parsed as T
}

/**
 * Refuse a coordinate action whose caller observed a different layout generation.
 * The guard is opt-in (the parameter is optional) so semantic target/ref actions and
 * existing callers keep working; a supplied value fails closed after any resize, scroll
 * or reflow, because the page's viewport-relative coordinates moved.
 * @param browser - the browser seam.
 * @param session - the browser session whose probe holds the layout epoch.
 * @param expected - the `layoutEpoch` printed by the snapshot that produced the coordinates.
 * @param signal - cancellation for the lightweight probe read.
 * @param toolName - the calling tool, for an actionable error.
 */
export async function assertLayoutEpoch(
  browser: NonNullable<Context['browser']>,
  session: BrowserSessionId,
  expected: unknown,
  signal: AbortSignal | undefined,
  toolName: string,
): Promise<void> {
  if (expected === undefined) return
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
    throw new Error(`${toolName}: layoutEpoch must be the non-negative integer returned by dsh_browser_snapshot`)
  }
  let row: { readonly layoutEpoch?: unknown }
  try {
    row = await probe<{ readonly layoutEpoch?: unknown }>(browser, session, 'scanRoots', [], signal)
  } catch (error) {
    throw new Error(`${toolName}: stale_layout_epoch: the page layout epoch could not be verified — capture a fresh dsh_browser_snapshot before using coordinates (${error instanceof Error ? error.message : String(error)})`)
  }
  const current = Number(row.layoutEpoch)
  if (!Number.isFinite(current) || current !== expected) {
    throw new Error(`${toolName}: stale_layout_epoch: the viewport layout changed since the snapshot (expected layoutEpoch ${expected}, current ${Number.isFinite(current) ? String(current) : 'unavailable'}). Capture a fresh dsh_browser_snapshot and derive coordinates again; the previous coordinates may now point at a different element.`)
  }
}

/**
 * A probe call that survives a navigation inside a batch.
 *
 * Submitting a form replaces the document, and the probe with it, so a later step in the same
 * batch would fail with `probe-not-installed` — measured on the first real benchmark run. One
 * reinstall and one retry is enough: a second failure is a real absence, not a stale context.
 */
export async function probeLive<T = unknown>(
  browser: NonNullable<Context['browser']>,
  session: BrowserSessionId,
  method: BrowserProbeMethod,
  args: readonly unknown[] = [],
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await probe<T>(browser, session, method, args, signal)
  } catch (error) {
    if (!/probe-not-installed|probe-method-missing/.test(String(error))) throw error
    await installProbe(browser, session, signal)
    return await probe<T>(browser, session, method, args, signal)
  }
}

/** Sleep. Long waits are capped by the caller, and the tool timeout still applies. */
export async function pause(ms: number): Promise<void> {
  await new Promise<void>(resolve => { setTimeout(resolve, ms) })
}

/** Poll until the callback returns something, or the budget runs out. */
export async function poll<T>(check: () => Promise<T | undefined>, budgetMs: number, intervalMs = 200): Promise<T | undefined> {
  const deadline = Date.now() + budgetMs
  const attempt = async (): Promise<T | undefined> => {
    try { return await check() } catch (error) {
      // A navigation or redirect can replace the Web guest document while a condition is
      // being probed. That is not a failed wait: the replacement document is the one to ask.
      if (isDocumentSwapRace(error)) return undefined
      throw error
    }
  }
  for (;;) {
    const value = await attempt()
    if (value !== undefined) return value
    const left = deadline - Date.now()
    if (left <= 0) return undefined
    // Timers may fire a millisecond before `Date.now()` reaches the deadline; the pause that
    // reaches it is the last one, so it is followed by exactly one final check.
    if (left <= intervalMs) {
      await pause(left)
      return await attempt()
    }
    await pause(intervalMs)
  }
}

/**
 * Run one read again after the Web guest replaces its document mid-read.
 *
 * This is the tool-side companion to the Web panel's own document-swap retry: it keeps other
 * carriers and shorter provider paths from turning a transient old-document acknowledgement
 * into a failed initial open. Mutating calls must not use this helper.
 */
export async function retryDocumentSwap<T>(operation: () => Promise<T>, signal?: AbortSignal, budgetMs = 10_000, intervalMs = 150): Promise<T> {
  const deadline = Date.now() + budgetMs
  for (;;) {
    try { return await operation() } catch (error) {
      if (!isDocumentSwapRace(error) || signal?.aborted) throw error
      const left = deadline - Date.now()
      if (left <= 0) throw error
      await pause(Math.min(intervalMs, left))
      signal?.throwIfAborted()
    }
  }
}

/**
 * One flat probe row: what a page can hand back through JSON.
 *
 * Concrete rather than `Record<string, unknown>`, because the tool output schema is a JSON value
 * and the compiler (rightly) refuses to promise that an `unknown` is one.
 */
export type ProbeRow = Record<string, string | number | boolean | null>

/**
 * Run one `dsh_browser_do` check-step assertion specification against the page.
 *
 * Shared by `dsh_browser_assert` and by the `{check: …}` step of `dsh_browser_do`, so a batch asserts
 * exactly what a standalone assertion call asserts.
 */
export async function runChecks(
  browser: NonNullable<Context['browser']>,
  session: BrowserSessionId,
  spec: { readonly selector?: string; readonly text?: string; readonly url?: string; readonly js?: string },
  signal?: AbortSignal,
): Promise<{ pass: boolean; checks: Array<{ kind: string; expected: string; actual: string; pass: boolean }> }> {
  const checks: Array<{ kind: string; expected: string; actual: string; pass: boolean }> = []
  if (spec.selector !== undefined) {
    const found = await probeLive<{ described?: string } | null>(browser, session, 'find', [{ css: spec.selector }], signal)
    checks.push({ kind: 'selector', expected: spec.selector, actual: found === null ? 'not found' : String(found.described ?? 'found'), pass: found !== null })
  }
  if (spec.text !== undefined) {
    const present = await pageOperationValue(browser, session, { operation: 'text', text: spec.text }, signal)
    const ok = present === 'true'
    checks.push({ kind: 'text', expected: spec.text, actual: ok ? 'present' : 'absent', pass: ok })
  }
  if (spec.url !== undefined) {
    const href = await pageOperationValue(browser, session, { operation: 'url' }, signal).then(text => text.replace(/^"|"$/g, ''))
    const ok = href.includes(spec.url)
    checks.push({ kind: 'url', expected: spec.url, actual: href, pass: ok })
  }
  if (spec.js !== undefined) {
    try {
      const value = await pageValue(browser, session, `(() => { try { return JSON.stringify({ ok: !!(${spec.js}) }) } catch (error) { return JSON.stringify({ ok: false, error: String(error) }) } })()`, signal)
      const parsed = JSON.parse(value) as { ok?: boolean; error?: string }
      checks.push({ kind: 'js', expected: spec.js, actual: parsed.ok === true ? 'truthy' : (parsed.error ?? 'falsy'), pass: parsed.ok === true })
    } catch (error) {
      checks.push({ kind: 'js', expected: spec.js, actual: String(error), pass: false })
    }
  }
  return { pass: checks.length > 0 && checks.every(check => check.pass), checks }
}
