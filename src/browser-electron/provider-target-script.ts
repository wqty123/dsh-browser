import type { BrowserElementTarget, BrowserExecuteResult } from '../browser/types.ts'
import { BrowserError } from '../browser/types.ts'
import { DEEP_DOM_SOURCE } from '../browser/deep-dom.ts'
import { TARGET_RESOLUTION_SOURCE } from '../browser/target-resolution.ts'
import { TARGET_SCRIPT_GRACE_MS, pagePollSlice, withTimeout, type ElectronViewHandle, type Tab } from './provider-core.ts'

/** Frame-scoped CDP operations target scripts need from the provider. */
export interface TargetScriptHost {
  sendFrameCommand(tab: Tab, targetId: string, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  interrupt(handle: ElectronViewHandle, timedOut: boolean): void
}

/** An in-page locate for one poll slice: `last` reports a miss, earlier slices answer `{ pending: true }`. */
export type TargetScript = ((sliceMs: number, last: boolean) => string) & { readonly target: BrowserElementTarget; readonly body: string }

/**
 * Build an in-page async IIFE that locates ONE element by css/text/xpath
 * (polling until it appears or the budget runs out) and then runs `body`
 * with `el` in scope. Shared by the target-based tools: click/type (②),
 * setValue/check/select/clear/getValue (③), and the scrape item wait.
 * A selector that fails to PARSE is reported immediately instead of being
 * polled until the budget expires — see the comment in `match`.
 */
export function buildTargetScript(spec: BrowserElementTarget, timeoutMs: number, body: string): TargetScript {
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
export async function evaluateTargetExpression(host: TargetScriptHost, tab: Tab, target: BrowserElementTarget, expression: string): Promise<BrowserExecuteResult> {
  const params = { expression, returnByValue: true, awaitPromise: true }
  let result: Record<string, unknown>
  try {
    result = target.frameTargetId === undefined
      ? await tab.handle.sendCommand('Runtime.evaluate', params)
      : await host.sendFrameCommand(tab, target.frameTargetId, 'Runtime.evaluate', params)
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
export async function runTargetScript(
  host: TargetScriptHost,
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
        : await host.sendFrameCommand(tab, script.target.frameTargetId, method, params)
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
      evaluateTargetExpression(host, tab, script.target, script(sliceMs, last)),
      Math.max(sliceMs, deadline - Date.now()) + TARGET_SCRIPT_GRACE_MS,
      signal,
      `${errorLabel} timed out after ${timeoutMs}ms`,
      timedOut => { host.interrupt(tab.handle, timedOut) },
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
