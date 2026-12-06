/**
 * Page-side probe client: fingerprints, observed effects, the installed probe, polling, and checks.
 * @module dsh-browser/tool-browser/probe-client
 */

import type { Context } from '@deepseek-ai/cordis'
import type { JsonValue } from './download-handoff.ts'
import { CURSOR_ID } from '../browser/page-overlay.ts'
import type { BrowserSessionId, BrowserPageOperationRequest, BrowserProbeMethod } from '../browser/types.ts'

const probeSessions = new WeakMap<object, Set<string>>()
const probeKey = (session: BrowserSessionId) => String(session)

export const effectProperties = {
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

function receiptUrl(value: string | undefined): string | undefined {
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

export async function observedEffect(browser: NonNullable<Context['browser']>, session: BrowserSessionId, before: string | undefined, receipt?: { action?: string; target?: JsonValue }): Promise<{ verified?: boolean; dispatch?: string; pageChanged?: boolean; navigated?: boolean; url?: string; outcome?: string; next?: string; note?: string; action?: string; target?: JsonValue }> {
  const after = await pageFingerprint(browser, session)
  if (before === undefined || after === undefined) return { ...receipt, dispatch: 'ok', outcome: 'unknown', next: 'observe', note: 'The effect could not be checked.' }
  const changed = before !== after
  const beforeUrl = fingerprintUrl(before)
  const afterUrl = fingerprintUrl(after)
  return {
    ...receipt,
    verified: changed,
    dispatch: 'ok',
    pageChanged: changed,
    ...beforeUrl !== undefined && afterUrl !== undefined ? { navigated: beforeUrl !== afterUrl } : {},
    ...afterUrl !== undefined ? { url: receiptUrl(afterUrl) } : {},
    outcome: 'unknown',
    next: changed ? 'observe' : 're-observe-or-verify-target',
    ...changed ? {} : { note: 'No visible change observed; the effect is uncertain.' },
  }
}

export function effectText(value: { verified?: boolean; note?: string; next?: string; state?: { refs?: unknown } }): string {
  const base = value.verified === true ? ` Visible change observed. next=${value.next ?? 'observe'}` : ` ${value.note ?? 'The effect could not be checked.'} next=${value.next ?? 'observe'}`
  const refs = Array.isArray(value.state?.refs) ? value.state.refs as Array<{ ref?: unknown; change?: unknown; kind?: unknown; label?: unknown }> : []
  if (refs.length === 0) return base
  return `${base}; refs ${refs.map(row => `e${String(row.ref)} ${String(row.change ?? 'new')} ${String(row.kind ?? 'element')} "${String(row.label ?? '').slice(0, 40)}"`).join(', ')}`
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

/** Refresh deep-root mutation bookkeeping before capturing refs; unsupported carriers simply skip it. */
export async function scanProbeRoots(browser: NonNullable<Context['browser']>, session: BrowserSessionId, signal?: AbortSignal): Promise<number | undefined> {
  const sessions = probeSessions.get(browser as object)
  if (sessions === undefined || !sessions.has(probeKey(session))) return undefined
  try {
    const parsed = JSON.parse(await pageOperationValue(browser, session, { operation: 'probe', method: 'scanRoots', args: [] }, signal)) as { mutationGeneration?: unknown }
    return typeof parsed.mutationGeneration === 'number' ? parsed.mutationGeneration : undefined
  } catch (error) { if (signal?.aborted) throw error; return undefined }
}

/** Install the fixed probe and report page failures immediately. */
export async function installProbe(browser: NonNullable<Context['browser']>, session: BrowserSessionId, signal?: AbortSignal): Promise<void> {
  await pageOperationValue(browser, session, { operation: 'install' }, signal)
  const key = probeKey(session)
  const sessions = probeSessions.get(browser as object) ?? new Set<string>()
  sessions.add(key)
  probeSessions.set(browser as object, sessions)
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
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    const left = deadline - Date.now()
    if (left <= 0) return undefined
    // Timers may fire a millisecond before `Date.now()` reaches the deadline; the pause that
    // reaches it is the last one, so it is followed by exactly one final check.
    if (left <= intervalMs) {
      await pause(left)
      return await check()
    }
    await pause(intervalMs)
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
 * Run one `dsh_browser_check` specification against the page.
 *
 * Shared by the `check` tool and by the `{check: …}` step of `dsh_browser_do`, so a batch asserts
 * exactly what a standalone call asserts.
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
