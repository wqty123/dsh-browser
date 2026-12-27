/**
 * BrowserProvider backed by the Web sidebar's sandboxed guest iframe.
 *
 * This is not CDP and does not pretend to be: commands travel through the authenticated host/client
 * hub and execute inside the proxied document. It exists because the product surface is the sidebar;
 * manual-only fallback remains for a host with no connected automation client.
 * @module dsh-builtin-browser/host/web-panel-provider
 */

import { randomUUID } from 'node:crypto'
import type { BrowserDownloadRequest, BrowserDownloadResult, BrowserExecuteRequest, BrowserExecuteResult, BrowserOpenRequest, BrowserPageOperationRequest, BrowserProvider, BrowserSessionId, BrowserTab, ExportedCookie } from '../browser/types.ts'
import { BrowserError, WEB_PANEL_AUTOMATION_CAPABILITIES, WEB_PANEL_AUTOMATION_PROVIDER_CAPABILITIES } from '../browser/types.ts'
import { browserSessionHandle, resolveSessionHandle, sessionWireId, tabWireId, type BrowserTabWireId } from '../browser/handles.ts'
import { sessionOwnerKey } from '../browser/session-owner.ts'
import { isDocumentSwapRace } from '../browser/document-swap.ts'
import { SessionOperationJournal } from '../browser/session-journal.ts'
import { pageOperationScript } from '../browser/page-probe.ts'
import { setLastOpen } from './open-slot.ts'
import type { WebPanelAutomationHub, WebPanelPageState } from './web-panel-automation.ts'
import { a11yScript, challengeScript, checkScript, clearValueScript, clickScript, clickSequenceScript, contentScript, fillFormScript, getValueScript, keyScript, navigationScript, scrapeScript, scrollScript, selectOptionScript, setValueScript, snapshotScript, typeScript, waitScript } from './web-panel-page-scripts.ts'

interface WebPanelSession {
  readonly id: BrowserSessionId
  readonly owner: string
  readonly tabId: BrowserTabWireId
  pageId?: string
  documentId?: string
  url: string
}

function ownerOf(label: string | undefined): string {
  return sessionOwnerKey(label) || 'default'
}

function evalResult(raw: unknown): BrowserExecuteResult {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const row = raw as { value?: unknown; exception?: unknown }
    if (typeof row.exception === 'string') return { ok: false, exception: row.exception }
    return { ok: true, value: row.value ?? null }
  }
  return { ok: true, value: raw ?? null }
}

/** Reads safe to repeat on the replacement document after a Web-sidebar document swap. */
const DOCUMENT_SWAP_READ_OPERATIONS = new Set([
  'snapshot', 'a11y', 'waitFor', 'detectChallenge', 'getValue', 'content', 'scrape',
  'install', 'probe', 'url', 'pulse', 'text',
])
const DOCUMENT_SWAP_RETRY_LIMIT = 5

/** One automation carrier for the connected Web sidebar of this conversation. */
export class WebPanelProvider implements BrowserProvider {
  readonly id = 'web-panel-automation'
  readonly carrierName = 'web-sidebar-guest'
  readonly capabilities = WEB_PANEL_AUTOMATION_PROVIDER_CAPABILITIES
  readonly operationJournal = new SessionOperationJournal()

  private readonly sessions = new Map<BrowserSessionId, WebPanelSession>()
  private readonly hub: WebPanelAutomationHub
  private readonly options: { readonly snapshotMaxElements?: number }

  constructor(hub: WebPanelAutomationHub, options: { readonly snapshotMaxElements?: number } = {}) {
    this.hub = hub
    this.options = options
  }

  available(): boolean {
    return true
  }

  async open(label?: string): Promise<BrowserSessionId> {
    const owner = ownerOf(label)
    const id = sessionWireId(browserSessionHandle(owner, randomUUID()))
    const tabId = tabWireId({ ...resolveSessionHandle(id), tab: randomUUID() })
    this.sessions.set(id, { id, owner, tabId, url: '' })
    return id
  }

  exists(session: BrowserSessionId): boolean {
    return this.sessions.has(session)
  }

  private session(session: BrowserSessionId): WebPanelSession {
    const found = this.sessions.get(session)
    if (found === undefined) throw new BrowserError(`browser: session "${session}" is not open`, 'BROWSER_SESSION_UNKNOWN')
    return found
  }

  private pageFor(session: WebPanelSession): WebPanelPageState {
    const pages = this.hub.livePages(session.owner)
    const found = session.pageId === undefined
      ? pages.find(page => page.ready)
      : pages.find(page => page.pageId === session.pageId)
    if (found === undefined) {
      throw new BrowserError('browser: the Web sidebar page is not connected; open or focus the sidebar and retry', 'BROWSER_SURFACE_UNAVAILABLE')
    }
    session.pageId = found.pageId
    session.documentId = found.documentId
    session.url = found.url
    return found
  }

  private async evaluateAutomation(session: BrowserSessionId, script: string, args: readonly unknown[] | undefined, timeoutMs: number, signal?: AbortSignal): Promise<BrowserExecuteResult> {
    const s = this.session(session)
    const page = this.pageFor(s)
    try {
      const raw = await this.hub.command(s.owner, page, { kind: 'evaluate', script, timeoutMs, ...args !== undefined ? { args } : {} }, Math.min(62_000, timeoutMs + 3_000), signal)
      return evalResult(raw)
    } catch (error) {
      return { ok: false, exception: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Retry a read across the Web sidebar's document-swap races.
   *
   * The guest can replace its document between the host choosing a page snapshot and the
   * command reply: the old command acknowledges with another document (identity mismatch), or
   * the new document is still between load phases (not ready). Wait for the replacement page
   * the hub reports, then run the same read against it. Mutating operations are never retried.
   */
  private async evaluateReadAcrossDocumentSwap(session: BrowserSessionId, operation: string, script: string, timeoutMs: number, signal?: AbortSignal): Promise<BrowserExecuteResult> {
    const s = this.session(session)
    const deadline = Date.now() + timeoutMs
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted()
      const page = this.pageFor(s)
      const remaining = Math.max(1, deadline - Date.now())
      const result = await this.evaluateAutomation(session, script, undefined, Math.min(timeoutMs, remaining), signal)
      if (result.ok || attempt >= DOCUMENT_SWAP_RETRY_LIMIT - 1 || Date.now() >= deadline
        || !DOCUMENT_SWAP_READ_OPERATIONS.has(operation) || !isDocumentSwapRace(result.exception)) return result
      const next = await this.waitForRetryablePage(s, page.documentId, page.ready, deadline, signal)
      if (next === undefined) return result
      s.pageId = next.pageId
      s.documentId = next.documentId
      s.url = next.url
    }
  }

  /**
   * Wait for a ready page that is safe to retry after a document-swap failure.
   *
   * A failed attempt can have seen the *same* document before it became ready (documentId and
   * loadId are already published while `ready` is still false). Waiting only for a different
   * document then sleeps out the whole command budget. Accept any ready page when the failed
   * attempt was unready; when it was ready, require a replacement document.
   */
  private async waitForRetryablePage(s: WebPanelSession, failedDocumentId: string | undefined, failedWasReady: boolean, deadline: number, signal?: AbortSignal): Promise<WebPanelPageState | undefined> {
    for (;;) {
      signal?.throwIfAborted()
      const pages = this.hub.livePages(s.owner).filter(page => page.ready && page.documentId !== undefined && page.loadId !== undefined)
      const candidate = pages.find(page => page.pageId === s.pageId) ?? pages[0]
      if (candidate !== undefined && (!failedWasReady || candidate.documentId !== failedDocumentId)) return candidate
      const remaining = deadline - Date.now()
      if (remaining <= 0) return undefined
      await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)))
    }
  }

  async execute(session: BrowserSessionId, request: BrowserExecuteRequest, signal?: AbortSignal): Promise<BrowserExecuteResult> {
    const timeoutMs = request.timeoutMs ?? 30_000
    const result = await this.evaluateAutomation(session, request.script, request.args, timeoutMs, signal)
    const s = this.session(session)
    if (request.trustedInternal !== true) {
      this.operationJournal.record(session, 'execute', { script: request.script }, result.ok, result.ok
        ? { result: typeof result.value === 'string' ? result.value.slice(0, 500) : JSON.stringify(result.value)?.slice(0, 500) }
        : { error: result.exception.slice(0, 500) })
    }
    return result
  }

  async openUrl(session: BrowserSessionId, request: BrowserOpenRequest, signal?: AbortSignal): Promise<void> {
    const s = this.session(session)
    if (request.newTab === true) {
      throw new BrowserError(
        'browser: the Web sidebar has one browsing tab; newTab is unsupported. Omit newTab to navigate the current page, or use the Desktop sidebar / surface: "builtin" for multiple tabs.',
        'BROWSER_TAB_UNSUPPORTED',
      )
    }
    if (!/^https?:\/\//iu.test(request.url)) throw new BrowserError('browser: panel requires an HTTP/HTTPS URL', 'BROWSER_URL_INVALID')
    const before = this.hub.page(s.owner)
    const already = before !== undefined && before.url === request.url && before.ready
    if (!already) {
      if (s.pageId === undefined) setLastOpen(request.url, Date.now(), s.owner, 'panel')
      else {
        const page = this.pageFor(s)
        await this.hub.command(s.owner, page, { kind: 'evaluate', script: navigationScript('navigate', request.url) }, 8_000, signal)
      }
      const page = await this.hub.waitForPage(s.owner, {
        timeoutMs: 20_000,
        signal,
        ...s.pageId === undefined ? { url: request.url } : { previousDocumentId: s.documentId },
      })
      s.pageId = page.pageId
      s.documentId = page.documentId
      s.url = page.url
    } else {
      s.pageId = before.pageId
      s.documentId = before.documentId
      s.url = before.url
    }
    this.operationJournal.record(session, 'navigate', { url: request.url }, true)
  }

  async listTabs(session: BrowserSessionId): Promise<readonly BrowserTab[]> {
    const s = this.session(session)
    return [{ id: s.tabId, url: s.url, active: true }]
  }

  async switchTab(session: BrowserSessionId, tabId: BrowserTabWireId): Promise<void> {
    const s = this.session(session)
    if (tabId !== s.tabId) throw new BrowserError(`browser: tab "${tabId}" is not open`, 'BROWSER_TAB_UNKNOWN')
  }

  async closeTab(session: BrowserSessionId, tabId: BrowserTabWireId): Promise<void> {
    const s = this.session(session)
    if (tabId !== s.tabId) throw new BrowserError(`browser: tab "${tabId}" is not open`, 'BROWSER_TAB_UNKNOWN')
    throw new BrowserError('browser: closing the human-visible Web sidebar tab is not available to the automation carrier', 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE')
  }

  async reset(): Promise<void> {
    throw new BrowserError('browser: reset cannot close the human-visible Web sidebar tab; navigate it instead', 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE')
  }

  async close(session: BrowserSessionId): Promise<void> {
    this.sessions.delete(session)
    this.operationJournal.clear(session)
  }

  async pageOperation(session: BrowserSessionId, request: BrowserPageOperationRequest, signal?: AbortSignal): Promise<BrowserExecuteResult> {
    const s = this.session(session)
    if (request.operation === 'pageEpoch') {
      const page = this.pageFor(s)
      return { ok: true, value: { frameId: page.documentId ?? page.pageId, loaderId: String(page.loadId ?? 0), url: page.url } }
    }
    if (request.operation === 'navigate' || request.operation === 'reload' || request.operation === 'back' || request.operation === 'forward') {
      const before = this.pageFor(s)
      const script = navigationScript(request.operation, request.operation === 'navigate' ? request.url : undefined)
      const sent = await this.evaluateAutomation(session, script, undefined, 5_000, signal)
      if (!sent.ok) return sent
      const page = await this.hub.waitForPage(s.owner, { previousDocumentId: before.documentId, timeoutMs: 20_000, signal })
      s.pageId = page.pageId
      s.documentId = page.documentId
      s.url = page.url
      this.operationJournal.record(session, request.operation, request.operation === 'navigate' ? { url: request.url } : {}, true)
      return { ok: true, value: null }
    }

    const cap = this.options.snapshotMaxElements ?? 60
    const timeoutMs = 'timeoutMs' in request && typeof request.timeoutMs === 'number' ? request.timeoutMs : 30_000
    const script = ((): string => {
      switch (request.operation) {
        case 'snapshot': return snapshotScript(request, cap)
        case 'a11y': return a11yScript(request, 500)
        case 'waitFor': return waitScript(request)
        case 'detectChallenge': return challengeScript()
        case 'click': return clickScript('target' in request ? { target: request.target } : request)
        case 'clickSequence': return clickSequenceScript(request)
        case 'type': return typeScript(request)
        case 'key': return keyScript(request.key)
        case 'scroll': return scrollScript(request)
        case 'setValue': return setValueScript(request)
        case 'clearField': return clearValueScript(request)
        case 'check': return checkScript(request)
        case 'selectOption': return selectOptionScript(request)
        case 'fillForm': return fillFormScript(request)
        case 'getValue': return getValueScript(request)
        case 'content': return contentScript(request)
        case 'scrape': return scrapeScript(request)
        case 'install':
        case 'probe':
        case 'url':
        case 'pulse':
        case 'fetch':
        case 'text':
        case 'drag':
        case 'upload':
          return pageOperationScript(request)
        default:
          throw new BrowserError(`browser: the Web sidebar carrier cannot execute fixed page operation ${String((request as { operation?: unknown }).operation)}`, 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE')
      }
    })()
    const result = await this.evaluateReadAcrossDocumentSwap(session, request.operation, script, timeoutMs, signal)
    const journalAction = ['click', 'type', 'setValue', 'fillForm'].includes(request.operation) ? request.operation : undefined
    if (journalAction !== undefined) {
      this.operationJournal.record(session, journalAction, {}, result.ok, result.ok ? {} : { error: result.exception.slice(0, 500) })
    }
    return result
  }

  async screenshot(): Promise<never> {
    throw new BrowserError('browser: the sandboxed Web sidebar cannot capture screenshots; use a CDP-backed carrier for pixels', 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE')
  }

  async download(_session: BrowserSessionId, _request: BrowserDownloadRequest): Promise<BrowserDownloadResult> {
    throw new BrowserError('browser: the Web sidebar carrier cannot save downloads through the automation channel', 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE')
  }

  async flushAuth(): Promise<readonly ExportedCookie[]> {
    throw new BrowserError('browser: cookie export is not available on the Web sidebar carrier', 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE')
  }

  async restoreAuth(): Promise<number> {
    throw new BrowserError('browser: cookie restore is not available on the Web sidebar carrier', 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE')
  }
}
