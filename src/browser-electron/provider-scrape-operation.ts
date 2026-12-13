/**
 * Fixed structured-scrape page operation. The operation is carrier-independent data in; this host-side
 * adapter owns slice polling, cancellation, interruption, and history evidence without widening the carrier port.
 * @module dsh-browser/browser-electron/provider-scrape-operation
 */

import type { BrowserExecuteResult, BrowserScrapeRequest, BrowserSessionId } from '../browser/types.ts'
import { BrowserError } from '../browser/types.ts'
import { DEEP_DOM_SOURCE } from '../browser/deep-dom.ts'
import {
  PROVIDER_TIMEOUTS,
  TARGET_SCRIPT_GRACE_MS,
  pagePollSlice,
  withTimeout,
  handleSendEvaluate,
  type ElectronViewHandle,
  type Session,
  type Tab,
} from './provider-core.ts'

/** The narrow provider machinery scrape needs; it is not a browser-service facade. */
export interface ScrapeOperationHost {
  session(session: BrowserSessionId): Session
  activeTab(s: Session): Tab
  interrupt(handle: ElectronViewHandle, timedOut: boolean): void
  record(s: Session, action: string, params: Record<string, unknown>, ok: boolean, detail?: { result?: string; error?: string }): void
  frameContexts?(tab: Tab): Promise<readonly import('./provider-core.ts').CdpFrameContext[]>
  evaluateFrame?(tab: Tab, frameTargetId: string, script: string, timeoutMs: number, signal?: AbortSignal): Promise<BrowserExecuteResult>
}

/** Execute the fixed scrape operation while preserving the caller budget inside bridge-safe slices. */
export async function scrapePageOperation(
  host: ScrapeOperationHost,
  session: BrowserSessionId,
  request: BrowserScrapeRequest,
  signal?: AbortSignal,
): Promise<BrowserExecuteResult> {
  const s = host.session(session)
  const tab = host.activeTab(s)
  signal?.throwIfAborted()
  const timeoutMs = request.timeoutMs ?? PROVIDER_TIMEOUTS.interaction
  const script = (sliceMs: number, last: boolean): string => `(async () => {${DEEP_DOM_SOURCE}
    const itemSel = ${JSON.stringify(request.item)}
    const fields = ${JSON.stringify(request.fields)}
    const sliceMs = ${String(sliceMs)}
    const last = ${String(last)}
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const parseField = f => {
      const m = /^(.*)@([A-Za-z][A-Za-z0-9_-]*)$/.exec(f.selector.trim())
      if (m) return { base: m[1].trim(), attr: m[2] }
      return { base: f.selector, attr: null }
    }
    const deadline = Date.now() + sliceMs
    let items = []
    for (;;) {
      // Immediate, like match() above: an unparseable selector can never match.
      try { items = __dshQueryAll(itemSel) }
      catch (error) { return { ok: false, error: 'invalid CSS selector ' + JSON.stringify(itemSel) + ' (' + String((error && error.message) || error) + ')' } }
      if (items.length > 0) break
      if (Date.now() >= deadline) return last ? { ok: false, error: 'no elements matched: ' + itemSel } : { pending: true }
      await sleep(100)
    }
    // Frame passes over-collect and the provider applies the caller's global window once
    // after merging; applying offset/limit independently in every renderer duplicates rows.
    const selected = items.slice(0, 500)
    const out = []
    for (const it of selected) {
      const row = {}
      for (const f of fields) {
        const { base, attr } = parseField(f)
        let el = null
        try { el = base === '' ? it : it.querySelector(base) } catch { el = null }
        if (!el) { row[f.name] = null; continue }
        if (attr !== null) {
          const v = el.getAttribute(attr)
          row[f.name] = attr === 'href' && el.tagName === 'A' && v ? new URL(v, el.baseURI).href : v
          continue
        }
        row[f.name] = (el.textContent || '').trim()
      }
      out.push(row)
    }
    return { ok: true, total: items.length, count: out.length, items: out }
  })()`
  const deadline = Date.now() + timeoutMs
  let value: { ok?: boolean; pending?: boolean; error?: string; total?: number; count?: number; items?: Record<string, string | null>[] }
  do {
    const { sliceMs, last } = pagePollSlice(deadline)
    const result = await withTimeout(
      handleSendEvaluate(tab.handle, script(sliceMs, last)),
      Math.max(sliceMs, deadline - Date.now()) + TARGET_SCRIPT_GRACE_MS,
      signal,
      `browser: scrape timed out after ${timeoutMs}ms`,
      timedOut => { host.interrupt(tab.handle, timedOut) },
    )
    if (!result.ok) throw new BrowserError(`browser: scrape evaluation failed: ${result.exception}`, 'BROWSER_SCRAPE_FAILED')
    value = result.value as typeof value
  } while (value?.pending === true)
  if (value.ok !== true) {
    // A selector can legitimately exist only inside a cross-origin frame. Root still gets its
    // chance first because same-origin/deep-DOM behavior is cheaper and historically exact.
    if (!/no elements matched/.test(value.error ?? '') || host.frameContexts === undefined || host.evaluateFrame === undefined) {
      throw new BrowserError(`browser: scrape failed: ${value.error ?? 'unknown'}`, 'BROWSER_SCRAPE_FAILED')
    }
  }
  const items = [...value.items ?? []]
  let total = value.total ?? items.length
  const offset = Math.max(0, Math.min(Math.trunc(Number(request.offset) || 0), 1000000))
  const limit = Math.max(0, Math.min(Math.trunc(Number.isFinite(Number(request.limit)) ? Number(request.limit) : 500), 500))
  if (host.frameContexts !== undefined && host.evaluateFrame !== undefined) {
    for (const context of await host.frameContexts(tab)) {
      try {
        const frameResult = await host.evaluateFrame(tab, context.targetId, script(timeoutMs, true), timeoutMs, signal)
        if (!frameResult.ok) continue
        const frameValue = frameResult.value as typeof value
        if (frameValue?.ok !== true) continue
        items.push(...frameValue.items ?? [])
        total += frameValue.total ?? (frameValue.items ?? []).length
      } catch {
        // Non-CDP or detached frame processes degrade to the root/same-origin scrape.
      }
    }
  }
  if (items.length === 0 && value.ok !== true) throw new BrowserError(`browser: scrape failed: ${value.error ?? 'unknown'}`, 'BROWSER_SCRAPE_FAILED')
  const windowed = items.slice(offset, offset + limit)
  host.record(s, 'scrape', { item: request.item, fields: request.fields.map(f => f.name) }, true, { result: `${windowed.length} items` })
  return { ok: true, value: { count: windowed.length, total, items: windowed } }
}
