/**
 * Fixed element-value read operation. Target location remains carrier machinery; this adapter owns
 * the read-only projection, history evidence, and result shape without widening the carrier port.
 * @module dsh-browser/browser-electron/provider-get-value-operation
 */

import type { BrowserElementTarget, BrowserExecuteResult, BrowserGetValueRequest, BrowserSessionId } from '../browser/types.ts'
import { PROVIDER_TIMEOUTS, type Session, type Tab } from './provider-core.ts'

type TargetScript = ((sliceMs: number, last: boolean) => string) & { readonly target: BrowserElementTarget; readonly body: string }

/** The narrow target-location and history machinery a value read needs. */
export interface GetValueOperationHost {
  session(session: BrowserSessionId): Session
  activeTab(s: Session): Tab
  buildTargetScript(spec: BrowserElementTarget, timeoutMs: number, body: string): TargetScript
  runTargetScript(tab: Tab, script: TargetScript, timeoutMs: number, signal: AbortSignal | undefined, errorCode: string, errorLabel: string): Promise<Record<string, unknown>>
  record(s: Session, action: string, params: Record<string, unknown>, ok: boolean, detail?: { result?: string; error?: string }): void
}

/** Execute the fixed getValue operation. */
export async function getValuePageOperation(
  host: GetValueOperationHost,
  session: BrowserSessionId,
  request: BrowserGetValueRequest,
  signal?: AbortSignal,
): Promise<BrowserExecuteResult> {
  const s = host.session(session)
  const tab = host.activeTab(s)
  signal?.throwIfAborted()
  const timeoutMs = request.timeoutMs ?? PROVIDER_TIMEOUTS.interaction
  const body = `
    const type = (el.type || '').toLowerCase()
    if (type === 'password') return { ok: true, value: null }
    if (type === 'checkbox' || type === 'radio') return { ok: true, value: null, checked: el.checked }
    if (el.tagName === 'SELECT') {
      const o = el.options[el.selectedIndex]
      return { ok: true, value: el.value, selectedText: o ? (o.textContent || '').trim() : null }
    }
    const v = el.value !== undefined ? el.value : el.textContent
    return { ok: true, value: v === undefined || v === null ? null : String(v) }
  `
  const script = host.buildTargetScript(request.target, timeoutMs, body)
  const out = await host.runTargetScript(tab, script, timeoutMs, signal, 'BROWSER_GET_VALUE_FAILED', 'browser: getValue')
  host.record(s, 'getValue', { target: request.target }, true)
  return {
    ok: true,
    value: {
      value: out.value === null || out.value === undefined ? null : String(out.value),
      ...out.checked !== undefined ? { checked: out.checked === true } : {},
      ...out.selectedText !== undefined && out.selectedText !== null ? { selectedText: String(out.selectedText) } : {},
    },
  }
}
