/**
 * Authenticated command hub between the Web host process and sandboxed sidebar guests.
 *
 * The guest iframe is deliberately opaque, so neither this process nor the trusted app frame may
 * reach into its DOM directly. The trusted app frame polls this hub; only after a command has been
 * bound to the server-minted document/load identity is it forwarded into the guest and answered.
 * @module dsh-builtin-browser/host/web-panel-automation
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { WEB_PANEL_AUTOMATION_ROUTE } from '../../assets/browser-policy.mjs'
import { readJsonBody } from './http-body.ts'
import { replyJson } from './json-reply.ts'
import { sessionOwnerKey } from '../browser/session-owner.ts'

const PAGE_STALE_MS = 10_000
const COMMAND_MAX_BYTES = 2 * 1024 * 1024

export interface WebPanelPageState {
  readonly owner: string
  readonly pageId: string
  readonly url: string
  readonly documentId?: string
  readonly loadId?: number
  readonly ready: boolean
  readonly seenAt: number
}

interface AutomationCommand {
  readonly id: string
  readonly owner: string
  readonly pageId: string
  readonly documentId?: string
  readonly loadId?: number
  readonly spec: Record<string, unknown>
  readonly createdAt: number
  deliveredAt?: number
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

function normalizedOwner(owner: string): string {
  return sessionOwnerKey(owner)
}

function sameDocument(command: AutomationCommand, page: WebPanelPageState): boolean {
  if (command.documentId !== undefined && command.documentId !== page.documentId) return false
  if (command.loadId !== undefined && command.loadId !== page.loadId) return false
  return true
}

/** Process-local hub; the route is authenticated by the composition root. */
export { WEB_PANEL_AUTOMATION_ROUTE }

export class WebPanelAutomationHub {
  private readonly pages = new Map<string, WebPanelPageState>()
  private readonly commands = new Map<string, AutomationCommand>()
  private readonly deliveryWaiters = new Map<string, Set<() => void>>()
  private sequence = 0

  private commandsFor(owner: string, pageId: string, state: WebPanelPageState): readonly AutomationCommand[] {
    return [...this.commands.values()]
      .filter(command => command.owner === owner && command.pageId === pageId && sameDocument(command, state))
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, 4)
  }

  private async waitForDelivery(owner: string, pageId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (timeoutMs <= 0 || signal?.aborted) return
    const key = normalizedOwner(owner) + ' ' + pageId
    await new Promise<void>(resolve => {
      const waiters = this.deliveryWaiters.get(key) ?? new Set<() => void>()
      if (!this.deliveryWaiters.has(key)) this.deliveryWaiters.set(key, waiters)
      let settled = false
      let timer: NodeJS.Timeout
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        waiters.delete(finish)
        if (this.deliveryWaiters.get(key) === waiters && waiters.size === 0) this.deliveryWaiters.delete(key)
        resolve()
      }
      timer = setTimeout(finish, timeoutMs)
      waiters.add(finish)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  private notifyDelivery(owner: string, pageId: string): void {
    const key = normalizedOwner(owner) + ' ' + pageId
    const waiters = this.deliveryWaiters.get(key)
    if (waiters === undefined) return
    this.deliveryWaiters.delete(key)
    for (const wake of waiters) wake()
  }

  private key(owner: string, pageId: string): string {
    return normalizedOwner(owner) + '' + pageId
  }

  /** Live pages for one conversation, freshest first. */
  livePages(owner: string, now = Date.now()): readonly WebPanelPageState[] {
    const keyOwner = normalizedOwner(owner)
    return [...this.pages.values()]
      .filter(page => page.owner === keyOwner && now - page.seenAt <= PAGE_STALE_MS)
      .sort((a, b) => b.seenAt - a.seenAt)
  }

  /** The freshest ready page for one owner, optionally constrained to a URL. */
  page(owner: string, url?: string): WebPanelPageState | undefined {
    const pages = this.livePages(owner).filter(page => page.ready && page.documentId !== undefined && page.loadId !== undefined)
    if (url !== undefined) {
      const exact = pages.find(page => page.url === url)
      if (exact !== undefined) return exact
    }
    return pages[0]
  }

  /** Wait until the sidebar reports a ready guest document for this owner. */
  async waitForPage(owner: string, options: { readonly url?: string; readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly previousDocumentId?: string } = {}): Promise<WebPanelPageState> {
    const timeoutMs = options.timeoutMs ?? 15_000
    const deadline = Date.now() + timeoutMs
    for (;;) {
      options.signal?.throwIfAborted()
      const pages = this.livePages(owner).filter(page => page.ready && page.documentId !== undefined && page.loadId !== undefined)
      const exact = options.url === undefined ? undefined : pages.find(page => page.url === options.url)
      const changed = options.previousDocumentId === undefined ? undefined : pages.find(page => page.documentId !== options.previousDocumentId)
      const page = exact ?? changed ?? (options.previousDocumentId === undefined ? pages[0] : undefined)
      if (page !== undefined) return page
      if (Date.now() >= deadline) {
        throw new Error(options.url === undefined
          ? 'the Web sidebar did not report a ready browser page within its deadline; if the window is hidden or minimized, restore it and retry'
          : `the Web sidebar did not finish loading ${options.url} within its deadline; if the window is hidden or minimized, restore it and retry`)
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 150)
        options.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('aborted'))
        }, { once: true })
      })
    }
  }

  /** Send one command to a ready page and wait for its result. */
  async command(owner: string, page: WebPanelPageState, spec: Record<string, unknown>, timeoutMs = 30_000, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted()
    const id = `${Date.now().toString(36)}-${++this.sequence}-${randomUUID()}`
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.commands.delete(id)
        reject(new Error(`web sidebar command timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      const command: AutomationCommand = {
        id,
        owner: normalizedOwner(owner),
        pageId: page.pageId,
        documentId: page.documentId,
        loadId: page.loadId,
        spec,
        createdAt: Date.now(),
        resolve: value => {
          clearTimeout(timer)
          this.commands.delete(id)
          resolve(value)
        },
        reject: error => {
          clearTimeout(timer)
          this.commands.delete(id)
          reject(error)
        },
        timer,
      }
      const abort = (): void => command.reject(new Error('aborted'))
      signal?.addEventListener('abort', abort, { once: true })
      command.timer.unref?.()
      this.commands.set(id, command)
      this.notifyDelivery(owner, page.pageId)
    })
  }

  /** Handle the trusted client poll. */
  async route(request: IncomingMessage, response: ServerResponse, signal?: AbortSignal): Promise<void> {
    if ((request.method ?? '').toUpperCase() !== 'POST') {
      replyJson(response, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    // Chrome parks hidden tabs and throttles their timers. The polling client may abort a
    // long-poll on a state change or resume; stop waiting for delivery as soon as that happens
    // instead of holding an orphaned waiter (and a browser connection) for the remaining budget.
    const disconnected = new AbortController()
    const onDisconnect = (): void => { if (!disconnected.signal.aborted) disconnected.abort() }
    const onResponseClose = (): void => { if (!response.writableEnded) onDisconnect() }
    const onSignal = (): void => onDisconnect()
    if (signal?.aborted === true) onDisconnect()
    else signal?.addEventListener('abort', onSignal, { once: true })
    response.once?.('close', onResponseClose)
    try {
      const body = await readJsonBody<Record<string, unknown>>(request, COMMAND_MAX_BYTES)
      if (disconnected.signal.aborted) return
      if (body.operation !== 'poll' || typeof body.owner !== 'string' || typeof body.pageId !== 'string') {
        replyJson(response, 400, { ok: false, error: 'invalid-poll' })
        return
      }
      const owner = normalizedOwner(body.owner)
      const pageId = body.pageId
      const now = Date.now()
      const key = this.key(owner, pageId)
      const state: WebPanelPageState = {
        owner,
        pageId,
        url: typeof body.url === 'string' ? body.url : '',
        ...typeof body.documentId === 'string' && body.documentId !== '' ? { documentId: body.documentId } : {},
        ...Number.isSafeInteger(body.loadId) ? { loadId: body.loadId as number } : {},
        ready: body.ready === true,
        seenAt: now,
      }
      this.pages.set(key, state)
      for (const [otherKey, page] of this.pages) {
        if (now - page.seenAt > PAGE_STALE_MS * 6) this.pages.delete(otherKey)
      }

      if (Array.isArray(body.results)) {
        for (const result of body.results) {
          if (result === null || typeof result !== 'object' || Array.isArray(result)) continue
          const row = result as Record<string, unknown>
          if (typeof row.id !== 'string') continue
          const command = this.commands.get(row.id)
          if (command === undefined || command.owner !== owner || command.pageId !== pageId) continue
          if (!sameDocument(command, state)) {
            command.reject(new Error('source iframe document changed'))
            continue
          }
          if (row.ok === true) command.resolve(row.value)
          else command.reject(new Error(typeof row.error === 'string' ? row.error : 'web sidebar command failed'))
        }
      }

      // A command bound to a replaced document cannot be delivered to the new one, and waiting
      // for its old-document reply would burn the whole command timeout. Reject it as the
      // document-swap race it is so a read can wait for the replacement document and retry.
      for (const command of [...this.commands.values()]) {
        if (command.owner === owner && command.pageId === pageId && !sameDocument(command, state)) {
          command.reject(new Error('source iframe document changed'))
        }
      }

      let commands = this.commandsFor(owner, pageId, state)
      const deadline = Date.now() + 8_000
      while (commands.length === 0 && !disconnected.signal.aborted) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        await this.waitForDelivery(owner, pageId, remaining, disconnected.signal)
        commands = this.commandsFor(owner, pageId, state)
      }
      if (disconnected.signal.aborted) return
      replyJson(response, 200, {
        ok: true,
        commands: commands.map(command => ({ id: command.id, spec: command.spec })),
      })
    } catch (error) {
      if (!disconnected.signal.aborted) replyJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    finally {
      response.off?.('close', onResponseClose)
      signal?.removeEventListener('abort', onSignal)
    }
  }

  /** Reject outstanding work when the plugin composition is disposed. */
  dispose(reason = 'web sidebar automation hub disposed'): void {
    for (const command of [...this.commands.values()]) command.reject(new Error(reason))
    for (const waiters of this.deliveryWaiters.values()) for (const wake of waiters) wake()
    this.deliveryWaiters.clear()
    this.pages.clear()
  }
}
