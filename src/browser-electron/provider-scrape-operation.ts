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

/** In-page extraction of every currently matched item container; shared by plain and scroll-collect scrapes. */
function extractionSource(request: BrowserScrapeRequest): string {
  return `
    const itemSel = ${JSON.stringify(request.item)}
    const fields = ${JSON.stringify(request.fields)}
    const parseField = f => {
      const m = /^(.*)@([A-Za-z][A-Za-z0-9_-]*)$/.exec(f.selector.trim())
      if (m) return { base: m[1].trim(), attr: m[2] }
      return { base: f.selector, attr: null }
    }
    const extractAll = () => {
      let items = []
      try { items = __dshQueryAll(itemSel) }
      catch (error) { return { ok: false, error: 'invalid CSS selector ' + JSON.stringify(itemSel) + ' (' + String((error && error.message) || error) + ')' } }
      const out = []
      for (const it of items) {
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
      return { ok: true, total: items.length, items: out }
    }
  `
}

/** One scroll-collect round trip: extract the mounted slice, then scroll one viewport and report advancement. */
async function scrollCollectPageOperation(
  host: ScrapeOperationHost,
  session: BrowserSessionId,
  request: BrowserScrapeRequest,
  signal?: AbortSignal,
): Promise<BrowserExecuteResult> {
  const s = host.session(session)
  const tab = host.activeTab(s)
  signal?.throwIfAborted()
  const collect = request.scrollCollect ?? {}
  const maxItems = Math.max(1, Math.min(Math.trunc(Number(collect.maxItems) || 5000), 5000))
  const maxScrolls = Math.max(1, Math.min(Math.trunc(Number(collect.maxScrolls) || 40), 500))
  const settleMs = Math.max(0, Math.min(Math.trunc(Number(collect.settleMs) || 250), 5000))
  const timeoutMs = Math.max(request.timeoutMs ?? PROVIDER_TIMEOUTS.interaction, settleMs * maxScrolls + 10_000)
  const deadline = Date.now() + Math.min(timeoutMs, 120_000)
  const dedupeFields = typeof collect.dedupeBy === 'string' ? [collect.dedupeBy] : Array.isArray(collect.dedupeBy) ? collect.dedupeBy.filter((f): f is string => typeof f === 'string') : []
  const keyOf = (row: Record<string, string | null>): string => {
    if (dedupeFields.length > 0) return JSON.stringify(dedupeFields.map(f => row[f] ?? null))
    const keys = Object.keys(row).sort()
    return JSON.stringify(keys.map(k => [k, row[k]]))
  }
  const evaluateSlice = async (script: string, label: string): Promise<Record<string, unknown>> => {
    const result = await withTimeout(
      handleSendEvaluate(tab.handle, script),
      Math.max(5000, deadline - Date.now()) + TARGET_SCRIPT_GRACE_MS,
      signal,
      `browser: scrape ${label} timed out`,
      timedOut => { host.interrupt(tab.handle, timedOut) },
    )
    if (!result.ok) throw new BrowserError(`browser: scrape evaluation failed: ${result.exception}`, 'BROWSER_SCRAPE_FAILED')
    const value = result.value as Record<string, unknown>
    if (value?.ok !== true) throw new BrowserError(`browser: scrape failed: ${String(value?.error ?? 'unknown')}`, 'BROWSER_SCRAPE_FAILED')
    return value
  }
  const extractScript = `(async () => {${DEEP_DOM_SOURCE}
${extractionSource(request)}; return extractAll() })()`
  const scrollScript = `(async () => {${DEEP_DOM_SOURCE}
    const containerSel = ${JSON.stringify(collect.container ?? '')}
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    let scroller = null
    if (containerSel !== '') {
      try { scroller = __dshQueryAll(containerSel)[0] || null } catch { scroller = null }
    }
    const before = scroller ? scroller.scrollTop : (window.scrollY || document.documentElement.scrollTop || 0)
    if (scroller) {
      scroller.scrollTop = before + Math.max(50, Math.round(scroller.clientHeight * 0.8))
    } else {
      window.scrollBy(0, Math.max(50, Math.round(window.innerHeight * 0.8)))
    }
    await sleep(${settleMs})
    const after = scroller ? scroller.scrollTop : (window.scrollY || document.documentElement.scrollTop || 0)
    const max = scroller ? (scroller.scrollHeight - scroller.clientHeight) : (Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement.scrollHeight) - window.innerHeight)
    return { ok: true, advanced: after > before + 1, atEnd: after >= max - 2 }
  })()`
  const seen = new Map<string, Record<string, string | null>>()
  let duplicates = 0
  let scrolls = 0
  let zeroNewStreak = 0
  let reachedEnd = false
  // The first extraction doubles as the item-selector wait: a virtualized list mounts its first
  // rows only after hydration, so poll briefly before declaring a miss.
  let first: Record<string, unknown> | undefined
  for (;;) {
    const value = await evaluateSlice(extractScript, 'extract')
    if ((value.items as unknown[]).length > 0) { first = value; break }
    if (Date.now() >= deadline - 500) throw new BrowserError(`browser: scrape failed: no elements matched: ${request.item}`, 'BROWSER_SCRAPE_FAILED')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const merge = (rows: Record<string, string | null>[]): number => {
    let added = 0
    for (const row of rows) {
      const key = keyOf(row)
      if (seen.has(key)) { duplicates += 1; continue }
      seen.set(key, row)
      added += 1
    }
    return added
  }
  let added = merge((first?.items ?? []) as Record<string, string | null>[])
  zeroNewStreak = added === 0 ? 1 : 0
  while (seen.size < maxItems && scrolls < maxScrolls && Date.now() < deadline - 500) {
    const scrolled = await evaluateSlice(scrollScript, 'scroll')
    scrolls += 1
    const value = await evaluateSlice(extractScript, 'extract')
    const newlyAdded = merge((value.items ?? []) as Record<string, string | null>[])
    if (newlyAdded === 0) zeroNewStreak += 1
    else zeroNewStreak = 0
    if (scrolled.advanced !== true || scrolled.atEnd === true) {
      if (zeroNewStreak >= 1) { reachedEnd = true; break }
    }
    if (zeroNewStreak >= 2) { reachedEnd = scrolled.atEnd === true || scrolled.advanced !== true; break }
  }
  const collected = [...seen.values()]
  const offset = Math.max(0, Math.min(Math.trunc(Number(request.offset) || 0), 1000000))
  const limitCap = Math.max(0, Math.min(Math.trunc(Number.isFinite(Number(request.limit)) ? Number(request.limit) : 500), 500))
  const windowed = collected.slice(offset, offset + Math.min(limitCap, maxItems))
  host.record(s, 'scrape', { item: request.item, fields: request.fields.map(f => f.name), scrollCollect: true }, true, { result: `${windowed.length} items` })
  return { ok: true, value: { count: windowed.length, total: collected.length, items: windowed, scrollsPerformed: scrolls, reachedEnd, deduplicatedCount: duplicates } }
}

/** Execute the fixed scrape operation while preserving the caller budget inside bridge-safe slices. */
export async function scrapePageOperation(
  host: ScrapeOperationHost,
  session: BrowserSessionId,
  request: BrowserScrapeRequest,
  signal?: AbortSignal,
): Promise<BrowserExecuteResult> {
  if (request.scrollCollect !== undefined) return scrollCollectPageOperation(host, session, request, signal)
  const s = host.session(session)
  const tab = host.activeTab(s)
  signal?.throwIfAborted()
  const timeoutMs = request.timeoutMs ?? PROVIDER_TIMEOUTS.interaction
  const offset = Math.max(0, Math.min(Math.trunc(Number(request.offset) || 0), 1000000))
  const limit = Math.max(0, Math.min(Math.trunc(Number.isFinite(Number(request.limit)) ? Number(request.limit) : 500), 500))
  const script = (sliceMs: number, last: boolean, windowSkip: number, windowTake: number): string => `(async () => {${DEEP_DOM_SOURCE}
    const itemSel = ${JSON.stringify(request.item)}
    const fields = ${JSON.stringify(request.fields)}
    const sliceMs = ${String(sliceMs)}
    const last = ${String(last)}
    const windowSkip = ${String(windowSkip)}
    const windowTake = ${String(windowTake)}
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
    // The provider owns one global row ordering (root first, then each OOPIF). Every renderer
    // counts all matches but extracts only its overlap with that global window.
    const start = Math.min(items.length, Math.max(0, windowSkip))
    const selected = items.slice(start, Math.min(items.length, start + Math.max(0, windowTake)))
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
      handleSendEvaluate(tab.handle, script(sliceMs, last, offset, limit)),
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
  let matched = value.ok === true
  let total = value.total ?? items.length
  let remainingSkip = Math.max(0, offset - Math.min(offset, total))
  let remainingTake = total > offset ? Math.max(0, limit - (value.items ?? []).length) : limit
  if (host.frameContexts !== undefined && host.evaluateFrame !== undefined) {
    for (const context of await host.frameContexts(tab)) {
      try {
        const frameResult = await host.evaluateFrame(tab, context.targetId, script(timeoutMs, true, remainingSkip, remainingTake), timeoutMs, signal)
        if (!frameResult.ok) continue
        const frameValue = frameResult.value as typeof value
        if (frameValue?.ok !== true) continue
        matched = true
        const frameTotal = frameValue.total ?? (frameValue.items ?? []).length
        items.push(...frameValue.items ?? [])
        total += frameTotal
        if (frameTotal <= remainingSkip) remainingSkip -= frameTotal
        else {
          const available = frameTotal - remainingSkip
          remainingTake = Math.max(0, remainingTake - Math.min(remainingTake, available))
          remainingSkip = 0
        }
      } catch {
        // Non-CDP or detached frame processes degrade to the root/same-origin scrape.
      }
    }
  }
  if (!matched) throw new BrowserError(`browser: scrape failed: ${value.error ?? 'unknown'}`, 'BROWSER_SCRAPE_FAILED')
  host.record(s, 'scrape', { item: request.item, fields: request.fields.map(f => f.name) }, true, { result: `${items.length} items` })
  return { ok: true, value: { count: items.length, total, items } }
}
