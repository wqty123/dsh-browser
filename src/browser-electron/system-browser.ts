import { PATH_NAMES, INSTALL_LOCATIONS } from '../../assets/browser-products.mjs'
import { CARRIER_CALL_TIMEOUT_MS, cdpVersionUrl, CDP_DEFAULT_ATTACH_PORT, CDP_ATTACH_PROBE_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
import { readFileSync, rmSync, statSync } from 'node:fs'
import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { acquireProfileLease, type ProfileLease } from './profile-lease.ts'
import { watchForeground, type ForegroundEvent, type ForegroundWatch, type ForegroundWatcher } from './foreground-watch.ts'
import { BrowserProcessOwnership, type ProcessOwnershipOptions } from './process-ownership.ts'
import type { HeadlessMode } from './system-browser-types.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { CommandOptions, ElectronBrowserViewHost, ElectronViewHandle, QuietRevealOptions } from './provider.ts'
import type { CarrierPage } from '../browser/types.ts'
import { readTabHandle, resolveSessionHandle, resolveTabHandle, sessionWireId, tabWireId, type BrowserSessionWireId, type BrowserTabWireId } from '../browser/handles.ts'
import {
  CdpClient,
  CLOSE_GRACE_MS,
  defaultLauncher,
  diagnosticTail,
  EXIT_GRACE_MS,
  PORT_PROBE_MS,
  QUIET_FRONT_SLACK,
  QUIET_PARK,
  QUIET_PARK_GAP,
  QUIET_PARK_LEFT_TOLERANCE,
  QUIET_PARK_TOP_TOLERANCE,
  QUIET_REVEAL_INSET,
  isBlankUrl,
  isBrowserProduct,
  isInternalTargetUrl,
  resolveLaunchMode,
  windowGeometry,
  type BrowserLauncher,
  type DetectedBrowser,
  type QuietFront,
  type SystemBrowserLaunchDiagnostic,
  type WindowGeometry,
} from './system-browser-detection.ts'
import { SystemBrowserLifecycle } from './system-browser-lifecycle.ts'
import { writeFileNoReplace } from './file-write.ts'
import { DOWNLOAD_JOB_CHUNK_BYTES, MAX_DOWNLOAD_BYTES, pageDownloadBase64, pageDownloadChunkBytes, pageDownloadChunkExpression, pageDownloadDiscardExpression, pageDownloadSize, pageDownloadStartExpression, pageDownloadStatusExpression, pageDownloadValue, type PageDownloadStatus } from './page-download.ts'

export { detectBrowser, resolveLaunchMode, searchSummary } from './system-browser-detection.ts'
export type { BrowserChannel, BrowserLauncher, DetectedBrowser, SystemBrowserLaunchDiagnostic } from './system-browser-detection.ts'

const CDP_CLOSE_GRACE_MS = 1_000

function closeCdpClient(client: CdpClient): Promise<void> {
  client.close()
  return new Promise(resolve => {
    const timer = setTimeout(resolve, CDP_CLOSE_GRACE_MS)
    timer.unref?.()
    void client.whenClosed().then(() => {
      clearTimeout(timer)
      resolve()
    }, () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

export class SystemBrowserViewHost extends SystemBrowserLifecycle implements ElectronBrowserViewHost {
  /**
   * Every page the browser holds that THIS HOST did not open.
   *
   * Chrome and Edge own their own page creation. A click on a link that opens a new page — or any
   * `window.open` — produces a page the provider never asked for, and nothing reports it back.
   * Those pages are real: they hold memory and stay until something closes them. Measured on a real
   * window: four pages present while `dsh_browser_list_tabs` reported one.
   *
   * Pages this host opened are EXCLUDED here rather than deduplicated by the caller, because the
   * caller cannot do it: the provider knows a tab by its own id, the carrier knows a page by its
   * CDP target id, and the two never match. The first version returned everything and relied on the
   * caller to filter, which reported the same page twice.
   *
   * Discovery is enabled before the connection is published, so
   * `Target.getTargets` also lists pages that existed before this client connected.
   * @returns the browser's pages that are not ours, or an empty list when it cannot answer.
   */
  async listPages(
    // The installed browser is one shared instance, not a per-conversation
    // panel, so ownership does not scope its listing.
    scope: BrowserSessionWireId,
    options: { readonly requireRunning?: boolean } = {},
  ): Promise<readonly CarrierPage[]> {
    // Looking for a page must never START the human's browser. Before this
    // check the reference-bar pump called listPages on every tick, whose
    // ensureClient() launched Edge on its own within seconds of the plugin
    // loading — measured with no open/navigate call at all.
    const liveClient = this.client
    if (options.requireRunning === true && (this.disposed || liveClient === undefined || !liveClient.isAlive())) return []
    try {
      const client = options.requireRunning === true && liveClient !== undefined ? liveClient : await this.ensureClient()
      const listed = await client.send('Target.getTargets', {}) as {
        targetInfos?: Array<{ targetId?: string; type?: string; url?: string; title?: string }>
      }
      const ours = new Set(this.sessions.values())
      return (listed?.targetInfos ?? [])
        .filter(entry => entry.type === 'page' && typeof entry.targetId === 'string')
        .filter(entry => !/^edge:\/\/sync-confirmation-dialog(?:\/|$)/.test(entry.url ?? ''))
        .filter(entry => !ours.has(entry.targetId as string))
        .map(entry => ({
          id: tabWireId({ ...resolveSessionHandle(scope), tab: `page:${entry.targetId as string}` }),
          url: typeof entry.url === 'string' ? entry.url : '',
          ...typeof entry.title === 'string' && entry.title !== '' ? { title: entry.title } : {},
        }))
    } catch {
      // A listing must not fail harder than driving does; the next command reports a real problem.
      return []
    }
  }

  /**
   * Close one page by the target id {@link listPages} reported.
   *
   * Only targets created by this owner/session on this connection may be closed.
   * @param id - the CDP target id.
   */
  async closePage(id: BrowserTabWireId, scope = sessionWireId(readTabHandle(id))): Promise<void> {
    const identity = resolveTabHandle(resolveSessionHandle(scope), id)
    const view = this.views.get(id)
    if (view === undefined && !identity.tab.startsWith('page:')) return
    const client = await this.ensureClient()
    const targetId = view === undefined ? identity.tab.replace(/^page:/, '') : this.sessions.get(view.session)
    if (targetId === undefined) throw new Error('dsh-builtin-browser: browser page is stale')
    const creator = this.createdTargets.get(client)?.get(targetId)
    if (creator === undefined) throw new Error('dsh-builtin-browser: personal or adopted tabs are detach-only; close the tab in the browser')
    resolveTabHandle(resolveSessionHandle(scope), creator)
    const answer = await client.send('Target.closeTarget', { targetId }) as { success?: boolean }
    if (answer.success !== true) throw new Error('dsh-builtin-browser: browser close was not acknowledged')
    this.createdTargets.get(client)?.delete(targetId)
  }

  createView(identity?: BrowserTabWireId): ElectronViewHandle {
    const viewId = identity ?? tabWireId({ owner: 'standalone', session: randomUUID(), tab: randomUUID() })
    const handleIdentity = readTabHandle(viewId)
    const sessionKey = `${handleIdentity.owner}\0${handleIdentity.session}`
    // The first view a session materializes may inherit a prepared single-page browser. Every
    // later view is an explicit additional/replacement tab and must get its own target instead.
    if (this.viewSessions.has(sessionKey)) this.freshTargetViews.add(viewId)
    else this.viewSessions.add(sessionKey)
    const handle: ElectronViewHandle = {
      id: viewId,
      // This is the real browser, not Electron: CDP's JPEG encoder works here, so the
      // provider may pass format and quality through instead of falling back to PNG.
      supportsCdpJpeg: true,
      sendCommand: async (method: string, params?: Record<string, unknown>, options?: CommandOptions) => {
      if (method === 'Browser.close' || method === 'Target.closeTarget' || method === 'Page.close') {
        throw new Error('dsh-builtin-browser: use explicit tab close; browser-wide and unowned-tab closes are not allowed')
      }
      // Background probes (reference bar pump, readiness checks) pass initialize: false and
      // must never relaunch a killed browser or recreate a tab the user closed (issue #105).
      const initialize = options?.initialize !== false
      let client: CdpClient
      if (initialize) {
        client = await this.ensureClient()
      } else {
        const liveClient = this.client
        if (this.disposed || liveClient === undefined || !liveClient.isAlive()) {
          throw new Error('dsh-builtin-browser: browser is not running')
        }
        client = liveClient
      }
      const cachedView = this.views.get(viewId)
      if (cachedView !== undefined && cachedView.client === client) {
        const cachedTarget = this.sessions.get(cachedView.session)
        if (cachedTarget !== undefined && client.destroyedTargets.has(cachedTarget)) {
          this.views.delete(viewId)
          this.sessions.delete(cachedView.session)
          if (!initialize) throw new Error('dsh-builtin-browser: target was closed')
        }
      }
      // A session belongs to the browser that issued it. Clearing the cache whenever a client is
      // dropped covers the ordinary case, but not this one: another call can be inside
      // ensureSession() holding the OLD client while this one discards it and clears, and that
      // call's `views.set` then lands afterwards — re-adding an entry naming a browser that is
      // gone. The identity check is what refuses it, and it costs a comparison rather than the
      // round trip that validating every cached session against the browser would cost.
      const liveView = this.views.get(viewId)
      if (!initialize && (liveView === undefined || liveView.client !== client)) {
        throw new Error('dsh-builtin-browser: view has no live page')
      }
      const session = liveView !== undefined && liveView.client === client
        ? liveView.session
        : await this.ensureSession(viewId)
      /**
       * Send one page command, rebuilding the attach once if the browser no longer knows the
       * session. Re-attaches to the original live target instead of spawning a blank page,
       * never rebuilds a target that was destroyed or closed by the user, and never initializes
       * a new page when `initialize: false` (issue #105).
       */
      const sendWithAttach = async (target: string): Promise<Record<string, unknown>> => {
        try {
          const command = await this.navigationTargetForCommand(client, viewId, target, method, params)
          const result = command.response ?? await client.send(method, params, command.sessionId)
          return (result ?? {}) as Record<string, unknown>
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (!/Session with given id not found|No session with given id/i.test(message)) throw error
          // If another concurrent call already started or finished reattaching this view, join it
          // instead of falling through to ensureSession() and spawning an orphan about:blank tab.
          const inFlight = this.sessionBuilding.get(viewId)
          if (inFlight !== undefined) {
            if (!initialize) throw error
            const joined = await inFlight
            const retried = await client.send(method, params, joined)
            return (retried ?? {}) as Record<string, unknown>
          }
          const current = this.views.get(viewId)
          if (current !== undefined && current.client === client && current.session !== target) {
            const retried = await client.send(method, params, current.session)
            return (retried ?? {}) as Record<string, unknown>
          }
          // Drop only the stale mapping for this exact client+session.
          if (current !== undefined && current.client === client && current.session === target) {
            this.views.delete(viewId)
          }
          const deadTarget = this.sessions.get(target)
          this.sessions.delete(target)
          if (!initialize) throw error
          if (deadTarget !== undefined) {
            if (client.destroyedTargets.has(deadTarget)) throw error
            // Register the reattach transaction synchronously before any await so concurrent
            // callers hitting the same stale session join it instead of spawning about:blank.
            const rebuilt = await this.reattachTarget(client, viewId, deadTarget)
            const retried = await client.send(method, params, rebuilt)
            return (retried ?? {}) as Record<string, unknown>
          }
          const rebuilt = await this.ensureSession(viewId)
          const retried = await client.send(method, params, rebuilt)
          return (retried ?? {}) as Record<string, unknown>
        }
      }
      try {
        return await sendWithAttach(session)
        } catch (error) {
          if (error instanceof Error && /timed out/.test(error.message)) this.clientSuspect = true
          if (!client.isAlive()) {
            if (this.client === client) {
              this.client = undefined
              this.forgetBrowserState()
            }
            client.close()
          }
          throw error
      }
      },
    }
    handle.download = async (url, savePath, options) => {
      const jobId = randomUUID()
      const started = await handle.sendCommand('Runtime.evaluate', {
        expression: pageDownloadStartExpression(url, jobId),
        returnByValue: true,
      }, options)
      const id = pageDownloadValue<string>(started)
      // The source page must already exist for every subsequent read. Passing initialize:false
      // keeps a user-closed tab closed instead of letting the transport recreate it as a blank tab.
      const attached = { ...options, initialize: false }
      try {
        let size = 0
        for (;;) {
          options?.signal?.throwIfAborted()
          if (options?.deadline !== undefined && Date.now() >= options.deadline) throw new Error('dsh-builtin-browser: download timed out')
          const polled = await handle.sendCommand('Runtime.evaluate', {
            expression: pageDownloadStatusExpression(id),
            returnByValue: true,
          }, attached)
          const status = pageDownloadValue<PageDownloadStatus>(polled)
          if (status.status === 'ready') {
            size = pageDownloadSize(status, MAX_DOWNLOAD_BYTES)
            break
          }
          if (status.status === 'error') throw new Error(`download failed: ${status.error || 'page download failed'}`)
          if (status.status === 'missing') throw new Error('download failed: page download job disappeared (the page may have navigated)')
          await new Promise(resolve => setTimeout(resolve, 200))
        }
        const chunks: Buffer[] = []
        for (let offset = 0; offset < size; offset += DOWNLOAD_JOB_CHUNK_BYTES) {
          options?.signal?.throwIfAborted()
          const expected = Math.min(DOWNLOAD_JOB_CHUNK_BYTES, size - offset)
          const chunk = await handle.sendCommand('Runtime.evaluate', {
            expression: pageDownloadChunkExpression(id, offset),
            awaitPromise: true,
            returnByValue: true,
          }, attached)
          chunks.push(pageDownloadChunkBytes(chunk, expected))
        }
        writeFileNoReplace(savePath, Buffer.concat(chunks, size))
      } finally {
        void handle.sendCommand('Runtime.evaluate', {
          expression: pageDownloadDiscardExpression(id),
          returnByValue: true,
        }, { ...options, initialize: false }).catch(() => {})
      }
    }
    return handle
  }

  destroyView(handle: ElectronViewHandle, _options?: { readonly keepPage?: boolean }): void {
    const cachedView = this.views.get(handle.id)
    this.views.delete(handle.id)
    this.freshTargetViews.delete(handle.id)
    if (cachedView === undefined) return
    const session = cachedView.session
    const targetId = this.sessions.get(session)
    this.sessions.delete(session)
    // Nothing to close if the browser was never started. The view itself only
    // detaches; closing its page is releasePage's explicit, ownership-gated job.
    if (targetId !== undefined) {
      this.preparedContentTargets.delete(targetId)
      void cachedView.client.send('Target.detachFromTarget', { sessionId: session }).catch(() => undefined)
    }
  }

  /**
   * Close the pages this host created for one conversation. Never starts the browser,
   * and never closes adopted or pre-existing pages.
   */
  async releasePage(scope?: BrowserSessionWireId): Promise<void> {
    const client = this.client
    if (this.disposed || client === undefined || !client.isAlive()) return
    // Only a browser this host owns may have pages closed automatically. A personal,
    // adopted or otherwise borrowed endpoint stays detach-only even when this host
    // created the target on it.
    if (this.ownedClients.get(client) === undefined) return
    const created = this.createdTargets.get(client)
    if (created === undefined || created.size === 0) return
    const wanted = scope === undefined ? undefined : resolveSessionHandle(scope)
    const closing: Promise<void>[] = []
    for (const [targetId, viewId] of [...created]) {
      if (wanted !== undefined) {
        try { resolveTabHandle(wanted, viewId) } catch { continue }
      }
      // A detached target may since have been adopted by another conversation. The
      // original conversation's cleanup must not close that conversation's active page.
      const currentView = [...this.views.entries()].find(([, view]) => this.sessions.get(view.session) === targetId)?.[0]
      if (currentView !== undefined && currentView !== viewId) continue
      closing.push(client.send('Target.closeTarget', { targetId })
        .then(answer => {
          if ((answer as { success?: boolean } | undefined)?.success === true) created.delete(targetId)
        }, () => undefined))
    }
    await Promise.all(closing)
  }

  /** Forget a conversation's views without closing pages that outlive it. */
  async retireSession(scope: BrowserSessionWireId): Promise<void> {
    const wanted = resolveSessionHandle(scope)
    for (const [viewId, view] of [...this.views]) {
      try { resolveTabHandle(wanted, viewId) } catch { continue }
      this.views.delete(viewId)
      const targetId = this.sessions.get(view.session)
      if (this.sessions.delete(view.session)) {
        if (targetId !== undefined) this.preparedContentTargets.delete(targetId)
        await view.client.send('Target.detachFromTarget', { sessionId: view.session }).catch(() => undefined)
      }
    }
  }

  /** Nothing to show: the browser owns its own windows. */
  showView(handle: ElectronViewHandle, _label?: string, options?: { readonly quiet?: boolean; readonly select?: boolean; readonly user?: boolean }): void {
    if (options?.user === true && (options.quiet === true || this.isQuiet())) void this.revealQuietWindow(handle, { select: true })
  }

  /**
   * Bring the target's page to the front, then report success.
   *
   * A failure is swallowed rather than propagated: a real Chrome window that refuses to come
   * forward is not a reason to refuse the click that follows. The barrier exists to order the
   * two, and the order is honoured either way.
   * @param handle - the view to present.
   */
  async presentView(handle: ElectronViewHandle, _label?: string, options?: { readonly quiet?: boolean; readonly select?: boolean; readonly user?: boolean }): Promise<void> {
    if (options?.quiet === true || this.isQuiet()) {
      if (options?.user === true) await this.revealQuietWindow(handle, { select: true })
      // Chromium delivers a synthesized press only to the active page in its window. Quiet mode
      // still has to activate the target; otherwise only the first background page can be clicked.
      // Unlike Page.bringToFront this does not ask for the window itself to be revealed.
      const view = this.views.get(handle.id)
      const targetId = view === undefined ? undefined : this.sessions.get(view.session)
      if (view !== undefined && targetId !== undefined) {
        try { await view.client.send('Target.activateTarget', { targetId }) } catch { /* The input command reports a dead page itself. */ }
      }
      return
    }
    try {
      await handle.sendCommand('Page.bringToFront')
    } catch {
      // Backgrounded, minimised, or a target that went away between the snapshot and the
      // click. The command that called this will report its own failure if the page is gone.
    }
  }

  /**
   * Best effort at bringing the browser's window forward.
   */
  async focus(): Promise<void> {
    if (this.child && await this.ownership.verify(this.child)) {
      try { this.child.kill('SIGCONT') } catch { /* Windows has no SIGCONT. */ }
    }
  }

  /**
   * Close the browser we launched, if we ever launched one.
   *
   * Teardown is awaitable and bounded: callers that own process shutdown must not finish while
   * the CDP socket and browser child are still active handles, but a browser that refuses every
   * close path must not keep the host alive forever either.
   */
  dispose(): Promise<void> {
    this.stopForeground()
    if (this.disposal !== undefined) return this.disposal
    this.disposed = true
    const client = this.client
    this.forgetBrowserState()
    this.client = undefined
    const disconnect = (async (): Promise<void> => {
      if (!client) return
      const owner = this.ownedClients.get(client)
      try {
        if (owner && await this.ownership.verify(owner)) {
          const result = await client.send('SystemInfo.getProcessInfo', {}, undefined, 1000) as { processInfo?: { type: string; id: number }[] }
          if (result.processInfo?.some(entry => entry.type === 'browser' && entry.id === owner.pid)
            && await this.ownership.verify(owner)) await client.send('Browser.close', {}, undefined, 1000)
        }
      } catch { /* An unverified endpoint is detach-only. */ }
      finally { await closeCdpClient(client) }
    })()
    const doomed = [this.child, ...this.stubborn.splice(0)].filter(
      (entry): entry is ChildProcess => entry !== undefined,
    )
    this.child = undefined
    for (const dying of doomed) {
      const force = (): void => { void this.stopChild(dying) }
      const timer = setTimeout(force, CLOSE_GRACE_MS)
      timer.unref?.()
      dying.once('exit', () => { clearTimeout(timer) })
    }
    const ephemeral = this.ephemeralDir
    let cleanupStarted = false
    let finishCleanup!: () => void
    const cleanupSettled = new Promise<void>(resolve => { finishCleanup = resolve })
    const cleanup = (): void => {
      if (cleanupStarted) return
      cleanupStarted = true
      void (async () => {
        const removeProfile = (): void => {
          if (ephemeral !== undefined && doomed.length > 0 && doomed.every(child => this.ownership.ownsDirectory(child, ephemeral) && this.ownedChildren.has(child)
            && (child.exitCode !== null || child.signalCode !== null))) rmSync(ephemeral, { recursive: true, force: true })
        }
        if (this.profileLease !== undefined) await this.profileLease.release(removeProfile)
        else removeProfile()
        this.profileLease = undefined
      })().catch(error => process.stderr.write(`[dsh-browser] profile release failed: ${String(error)}\n`))
        .finally(finishCleanup)
    }
    const live = doomed.filter(child => child.exitCode === null && child.signalCode === null)
    if (live.length > 0) {
      const remaining = new Set(live)
      for (const child of live) child.once('exit', () => {
        remaining.delete(child)
        if (remaining.size === 0) cleanup()
      })
      // A process that ignores Browser.close gets a kill after CLOSE_GRACE_MS; if even that never
      // produces an exit event, teardown still settles so process shutdown cannot hang behind it.
      const abandon = setTimeout(() => {
        remaining.clear()
        cleanup()
      }, CLOSE_GRACE_MS + EXIT_GRACE_MS)
      abandon.unref?.()
      for (const child of live) child.once('exit', () => { if (remaining.size === 0) clearTimeout(abandon) })
    } else if (client !== undefined) {
      void disconnect.then(cleanup, cleanup)
    } else {
      cleanup()
    }
    this.disposal = Promise.allSettled([disconnect, cleanupSettled]).then(() => {})
    return this.disposal
  }

  /**
   * Verify an existing target is still alive and re-attach to it, sharing one in-flight transaction
   * across concurrent callers for the same view and never creating a replacement blank page.
   */
  private async reattachTarget(client: CdpClient, viewId: string, targetId: string): Promise<string> {
    const existing = this.views.get(viewId)
    if (existing !== undefined && existing.client === client) return existing.session
    const inFlight = this.sessionBuilding.get(viewId)
    if (inFlight !== undefined) return await inFlight
    const building = (async (): Promise<string> => {
      if (client.destroyedTargets.has(targetId)) {
        throw new Error('dsh-builtin-browser: CDP error: Session with given id not found.')
      }
      const alive = await client.send('Target.getTargets', {})
        .then(listed => Array.isArray((listed as { targetInfos?: unknown }).targetInfos)
          ? (listed as { targetInfos: Array<{ targetId?: unknown }> }).targetInfos.some(entry => entry.targetId === targetId)
          : true)
        .catch(() => true)
      if (!alive) {
        throw new Error('dsh-builtin-browser: CDP error: Session with given id not found.')
      }
      const attached = await client.send('Target.attachToTarget', { targetId, flatten: true }) as { sessionId?: string }
      const sessionId = attached?.sessionId
      if (typeof sessionId !== 'string') {
        throw new Error(`dsh-builtin-browser: could not reattach to existing page ${targetId}`)
      }
      await this.presentAsChrome(client, sessionId)
      this.sessions.set(sessionId, targetId)
      this.views.set(viewId, { session: sessionId, client })
      return sessionId
    })().finally(() => {
      this.sessionBuilding.delete(viewId)
    })
    this.sessionBuilding.set(viewId, building)
    return await building
  }

  /**
   * The flattened session for a view, creating its page on first use.
   */
  private async ensureSession(viewId: string): Promise<string> {
    const inFlight = this.sessionBuilding.get(viewId)
    if (inFlight !== undefined) return await inFlight
    const building = this.buildSession(viewId).finally(() => {
      this.sessionBuilding.delete(viewId)
    })
    this.sessionBuilding.set(viewId, building)
    return await building
  }

  /** Create and attach the target for one view. Serialised by {@link ensureSession}. */
  private async buildSession(viewId: string): Promise<string> {
    const client = await this.ensureClient()
    const previous = this.targetBuilds.get(client) ?? Promise.resolve()
    let release!: () => void
    const building = new Promise<void>(resolve => { release = resolve })
    this.targetBuilds.set(client, building)
    await previous
    try {
      const freshTarget = this.freshTargetViews.has(viewId)
      const prepared = this.attachedExistingBrowser && !freshTarget
        ? await this.adoptSingleContentTarget(client)
        : undefined
      const adopted = prepared?.targetId ?? await this.adoptBlankTarget(client)
      const targetId = adopted ?? await this.createTarget(client, viewId)
      const attached = await client.send('Target.attachToTarget', { targetId, flatten: true }) as { sessionId?: string }
      const sessionId = attached?.sessionId
      if (typeof sessionId !== 'string') throw new Error('dsh-builtin-browser: the browser did not attach to the new page')
      // A blank startup tab carries no user document, so legacy ownership semantics still apply:
      // the session may explicitly close it. A prepared content page remains detach-only.
      if (adopted !== undefined && prepared === undefined) this.rememberTarget(client, targetId, viewId)
      if (prepared !== undefined) this.preparedContentTargets.set(targetId, { viewId, url: prepared.url })
      await this.clearDisplays(client, sessionId, targetId)
      await this.presentAsChrome(client, sessionId)
      this.sessions.set(sessionId, targetId)
      this.views.set(viewId, { session: sessionId, client })
      return sessionId
    } finally {
      release()
      if (this.targetBuilds.get(client) === building) this.targetBuilds.delete(client)
    }
  }

  /**
   * A prepared personal page is attach-only context, not a navigation target. If the first
   * automation navigation names another URL, move this view onto its own blank target and leave
   * the prepared page (and any unsaved input in it) untouched.
   */
  private async navigationTargetForCommand(client: CdpClient, viewId: string, sessionId: string, method: string, params?: Record<string, unknown>): Promise<{ readonly sessionId: string; readonly response?: Record<string, unknown> }> {
    if (method !== 'Page.navigate' || typeof params?.url !== 'string') return { sessionId }
    const url = params.url
    const targetId = this.sessions.get(sessionId)
    if (targetId === undefined) return { sessionId }
    const prepared = this.preparedContentTargets.get(targetId)
    if (prepared === undefined || prepared.viewId !== viewId) return { sessionId }
    const listed = await client.send('Target.getTargets', {}).catch(() => undefined) as { targetInfos?: Array<{ targetId?: string; url?: string }> } | undefined
    const tree = await client.send('Page.getFrameTree', undefined, sessionId).catch(() => undefined) as { frameTree?: { frame?: { id?: string; loaderId?: string; url?: string } } } | undefined
    const frame = tree?.frameTree?.frame
    const currentUrl = listed?.targetInfos?.find(entry => entry.targetId === targetId)?.url ?? frame?.url ?? prepared.url
    if (currentUrl === url && typeof frame?.id === 'string' && typeof frame.loaderId === 'string') {
      this.preparedContentTargets.delete(targetId)
      return { sessionId, response: { frameId: frame.id, loaderId: frame.loaderId } }
    }
    const replacementTarget = await this.createTarget(client, viewId)
    const attached = await client.send('Target.attachToTarget', { targetId: replacementTarget, flatten: true }) as { sessionId?: string }
    const replacementSession = attached?.sessionId
    if (typeof replacementSession !== 'string') throw new Error('dsh-builtin-browser: the browser did not attach to the replacement page')
    await client.send('Target.detachFromTarget', { sessionId }).catch(() => undefined)
    this.sessions.delete(sessionId)
    this.sessions.set(replacementSession, replacementTarget)
    this.views.set(viewId, { session: replacementSession, client })
    this.preparedContentTargets.delete(targetId)
    await this.clearDisplays(client, replacementSession, replacementTarget)
    await this.presentAsChrome(client, replacementSession)
    return { sessionId: replacementSession }
  }

  private async presentAsChrome(client: CdpClient, sessionId: string): Promise<void> {
    this.plainUserAgent ??= (client.send('Browser.getVersion', {}) as Promise<{ userAgent?: string }>)
      .then(info => typeof info?.userAgent === 'string' && info.userAgent.includes('HeadlessChrome/')
        ? info.userAgent.replace(/HeadlessChrome\//u, 'Chrome/') : undefined, () => undefined)
    const userAgent = await this.plainUserAgent
    if (userAgent === undefined) return
    await client.send('Emulation.setUserAgentOverride', { userAgent }, sessionId).catch(() => {})
  }

  async adoptPage(identity: BrowserTabWireId, scope = sessionWireId(readTabHandle(identity))): Promise<ElectronViewHandle> {
    const tab = resolveTabHandle(resolveSessionHandle(scope), identity).tab
    if (!tab.startsWith('page:')) throw new Error('dsh-builtin-browser: invalid carrier page handle')
    const targetId = tab.slice('page:'.length)
    const handle = this.createView(identity)
    const client = await this.ensureClient()
    const attached = await client.send('Target.attachToTarget', { targetId, flatten: true }) as { sessionId?: string }
    const sessionId = attached?.sessionId
    if (typeof sessionId !== 'string') {
      throw new Error(`dsh-builtin-browser: could not attach to the existing page ${targetId}`)
    }
    this.sessions.set(sessionId, targetId)
    this.views.set(handle.id, { session: sessionId, client })
    return handle
  }

  /**
   * Adopt the one user-content page an attached browser already has.
   *
   * This mirrors browser-use's CDP attach semantics: when the operator pointed us at a browser
   * with exactly one real page, that page is the prepared context and a fresh blank tab would hide
   * it. Two or more content pages are ambiguous, so this returns undefined and the normal blank /
   * created target path leaves the choice to `list_tabs` instead of guessing.
   */
  private async adoptSingleContentTarget(client: CdpClient): Promise<{ readonly targetId: string; readonly url: string } | undefined> {
    const listed = await client.send('Target.getTargets', {}) as {
      targetInfos?: Array<{ targetId?: string; type?: string; url?: string }>
    }
    if (!Array.isArray(listed?.targetInfos)) throw new Error('dsh-builtin-browser: the browser did not acknowledge its target inventory')
    const claimed = new Set(this.sessions.values())
    const content = listed.targetInfos.filter(entry => entry.type === 'page'
      && typeof entry.targetId === 'string'
      && !isInternalTargetUrl(entry.url))
    if (content.length !== 1) return undefined
    const targetId = content[0]?.targetId
    return targetId !== undefined && !claimed.has(targetId) ? { targetId, url: content[0]?.url ?? '' } : undefined
  }

  private async adoptBlankTarget(client: CdpClient): Promise<string | undefined> {
    const listed = await client.send('Target.getTargets', {}) as {
      targetInfos?: Array<{ targetId?: string; type?: string; url?: string }>
    }
    if (!Array.isArray(listed?.targetInfos)) throw new Error('dsh-builtin-browser: the browser did not acknowledge its target inventory')
    const claimed = new Set(this.sessions.values())
    for (const entry of listed.targetInfos) {
      if (entry.type !== 'page' || typeof entry.targetId !== 'string') continue
      if (!isBlankUrl(entry.url)) continue
      if (claimed.has(entry.targetId)) continue
      return entry.targetId
    }
    return undefined
  }

  /** Create one page, refusing to go on without an id. */
  private createTarget(client: CdpClient, viewId: string): Promise<string> {
    const run = this.createTargetNow(client, viewId)
    this.creating = run.then(() => undefined, () => undefined)
    return run
  }


  /**
   * A quiet launch makes Chromium open every new window off-screen, so a window a person or a page
   * opens (Ctrl+N, a popup) is brought on-screen, unless it is a popup of a window still parked.
   */
  protected placeOpenedWindows(client: CdpClient): void {
    client.onEvent((method, params) => {
      if (method !== 'Target.targetCreated' || !this.launchParked) return
      const info = (params as { targetInfo?: { targetId?: unknown; type?: unknown; openerId?: unknown } } | undefined)?.targetInfo
      if (info?.type === 'page' && typeof info.targetId === 'string') void this.placeOpenedWindow(client, info.targetId, info.openerId)
    })
  }

  private async placeOpenedWindow(client: CdpClient, targetId: string, openerId: unknown): Promise<void> {
    try {
      for (let pending = this.creating; ; pending = this.creating) {
        await pending
        if (pending === this.creating) break
      }
      if (this.createdTargets.get(client)?.has(targetId) === true) return
      const windowOf = async (id: string) => (await client.send('Browser.getWindowForTarget', { targetId: id }) as { windowId?: unknown; bounds?: { left?: unknown; top?: unknown } } | undefined)
      const found = await windowOf(targetId)
      const left = found?.bounds?.left
      const top = found?.bounds?.top
      // Allow tolerance for DPI rounding or Windows clamping when matching the parked launch spot.
      const nearParked = typeof left === 'number' && left >= QUIET_PARK.left - QUIET_PARK_LEFT_TOLERANCE
        && (typeof top !== 'number' || Math.abs(top - QUIET_PARK.top) <= QUIET_PARK_TOP_TOLERANCE)
      if (typeof found?.windowId !== 'number' || !nearParked || this.quietParked.has(found.windowId)) return
      if (typeof openerId === 'string' && openerId !== '') {
        const opener = await windowOf(openerId).catch(() => undefined)
        if (typeof opener?.windowId === 'number' && this.quietParked.has(opener.windowId)) {
          this.quietParked.add(found.windowId)
          this.watchQuietFocus(client)
          return
        }
      }
      await this.moveOnScreen(client, found.windowId)
    } catch {
      // A window that closed or a browser that went away needs no placing.
    }
  }

  private async createTargetNow(client: CdpClient, viewId: string): Promise<string> {
    const quiet = this.isQuiet()
    const { created, parked } = quiet
      ? await this.createQuietTarget(client)
      : { created: await this.createPlainTarget(client), parked: false }
    const targetId = (created as { targetId?: string } | undefined)?.targetId
    if (typeof targetId !== 'string' || targetId === '') throw new Error('dsh-builtin-browser: the browser did not create a page')
    this.rememberTarget(client, targetId, viewId)
    if (parked) await this.parkQuietWindow(client, targetId)
    return targetId
  }

  /**
   * `background` only keeps the user's tab active inside an existing window; the first page after
   * `--no-startup-window` opens a new one. `focus: false` keeps keyboard focus where it was, and the
   * window is created off-screen in the normal state: a minimized window is hidden to the page, so
   * rAF stops and rAF-driven pages never render. A Chromium that rejects the bounds gets the page
   * without them and the window is moved off-screen right after. A tab joining an existing window
   * leaves that window where the user has it.
   */
  private async createQuietTarget(client: CdpClient): Promise<{ readonly created: unknown; readonly parked: boolean }> {
    const params = { url: 'about:blank', background: true, focus: false }
    const listed = await client.send('Target.getTargets') as { targetInfos?: Array<{ type?: string }> } | undefined
    if (listed?.targetInfos?.some(entry => entry.type === 'page') === true) {
      return { created: await client.send('Target.createTarget', params), parked: false }
    }
    try {
      return { created: await client.send('Target.createTarget', { ...params, newWindow: true, ...QUIET_PARK }), parked: true }
    } catch {
      return { created: await client.send('Target.createTarget', params), parked: true }
    }
  }

  /** A browser launched while quiet opens new windows off-screen, so a first window after quiet is turned off is placed on-screen. */
  private async createPlainTarget(client: CdpClient): Promise<unknown> {
    const params = { url: 'about:blank' }
    if (!this.launchParked) return client.send('Target.createTarget', params)
    const listed = await client.send('Target.getTargets') as { targetInfos?: Array<{ type?: string }> } | undefined
    if (listed?.targetInfos?.some(entry => entry.type === 'page') === true) return client.send('Target.createTarget', params)
    try {
      return await client.send('Target.createTarget', { ...params, newWindow: true, left: QUIET_REVEAL_INSET, top: QUIET_REVEAL_INSET })
    } catch {
      const created = await client.send('Target.createTarget', params)
      const targetId = (created as { targetId?: string } | undefined)?.targetId
      if (typeof targetId === 'string' && targetId !== '') {
        const found = await client.send('Browser.getWindowForTarget', { targetId }).catch(() => undefined) as { windowId?: unknown } | undefined
        if (typeof found?.windowId === 'number') await this.moveOnScreen(client, found.windowId).catch(() => undefined)
      }
      return created
    }
  }


  private async parkQuietWindow(client: CdpClient, targetId: string): Promise<void> {
    try {
      const found = await client.send('Browser.getWindowForTarget', { targetId }) as { windowId?: unknown; bounds?: { left?: unknown; top?: unknown } } | undefined
      if (typeof found?.windowId !== 'number') return
      if (found.bounds?.left !== QUIET_PARK.left || found.bounds?.top !== QUIET_PARK.top) {
        await client.send('Browser.setWindowBounds', { windowId: found.windowId, bounds: { ...QUIET_PARK } })
      }
      this.quietParked.add(found.windowId)
      this.parkedTargets.set(targetId, found.windowId)
      this.watchQuietFocus(client)
    } catch {
      // Without its id the window cannot be moved or revealed later, so it stays where Chromium put it.
    }
  }

  /**
   * Move a parked window past any display it still overlaps. The page's `screen` is the display
   * the window overlaps most (or the nearest one), so stepping past it until no display claims the
   * window clears the union of all displays, wherever the provisional position landed.
   */
  private async clearDisplays(client: CdpClient, sessionId: string, targetId: string): Promise<void> {
    const windowId = this.parkedTargets.get(targetId)
    if (windowId === undefined) return
    this.parkedTargets.delete(targetId)
    try {
      for (let step = 0; step < 8; step++) {
        const g = await windowGeometry(client, sessionId)
        if (g === undefined) return
        const overlaps = g.x < g.sl + g.sw && g.x + g.ow > g.sl && g.y < g.st + g.sh && g.y + g.oh > g.st
        if (!overlaps) return
        await client.send('Browser.setWindowBounds', { windowId, bounds: { left: g.sl + g.sw + QUIET_PARK_GAP, top: g.st } })
      }
    } catch {
      // A page that cannot report its geometry keeps the provisional position.
    }
  }


  private quietWatched(): boolean { return this.quietParked.size > 0 || this.quietFront !== undefined }

  /**
   * A CDP click focuses the page, not the window, but Chrome activates its window for a tab the click
   * opens; the watcher gives that foreground back. Our Chrome in the foreground off every display
   * otherwise means a person activated the parked window from the taskbar or Alt-Tab. Asked of the OS,
   * it works with no view attached (after a reset).
   */
  private watchQuietFocus(client: CdpClient): void {
    if (this.foreground !== undefined || this.foregroundStarting) return
    this.foregroundStarting = true
    void (async () => {
      try {
        const info = await client.send('SystemInfo.getProcessInfo', {}, undefined, 1000) as { processInfo?: Array<{ type?: string; id?: number }> } | undefined
        const pid = info?.processInfo?.find(entry => entry.type === 'browser')?.id
        if (typeof pid !== 'number' || this.disposed || !this.quietWatched()) return this.sendQuietFront()
        const watch = this.watchForeground(event => { if (event.pid === pid) void this.onForeground(client, event) }, reason => {
          if (!this.foregroundFailed) {
            this.foregroundFailed = true
            console.warn(`[dsh-browser] quiet window: cannot watch the foreground window (${reason}); the panel and takeovers still bring it on-screen`)
          }
          if (this.foreground === watch) this.foreground = undefined
          this.sendQuietFront()
        }, pid)
        this.foreground = watch
        if (watch === undefined) this.sendQuietFront()
      } catch {
        // Without the browser's process id, the panel and a takeover still reveal the window.
        this.sendQuietFront()
      } finally {
        this.foregroundStarting = false
      }
    })()
  }

  private async onForeground(client: CdpClient, event: ForegroundEvent): Promise<void> {
    if (event.yielded === true) return
    if (event.offscreen) {
      for (const windowId of [...this.quietParked]) {
        this.quietParked.delete(windowId)
        this.quietRevealed.add(windowId)
        await this.moveOnScreen(client, windowId, await this.sessionInWindow(client, windowId)).catch(() => undefined)
      }
    } else if (this.quietFront !== undefined && await this.isFrontWindow(this.quietFront, event)) {
      const front = this.quietFront
      this.quietFront = undefined
      await front.client.send('Page.bringToFront', {}, front.session).catch(() => undefined)
    }
    if (!this.quietWatched()) this.stopForeground()
  }

  /** A page attached in the window, to measure the display it lands on. */
  private async sessionInWindow(client: CdpClient, windowId: number): Promise<string | undefined> {
    for (const view of [...this.views.values()]) {
      const targetId = this.sessions.get(view.session)
      if (targetId === undefined || view.client !== client) continue
      const found = await client.send('Browser.getWindowForTarget', { targetId }).catch(() => undefined) as { windowId?: unknown } | undefined
      if (found?.windowId === windowId) return view.session
    }
    return undefined
  }

  /** The watcher names the process, not the window: only the takeover's own window, where it now is, counts. */
  private async isFrontWindow(front: QuietFront, event: ForegroundEvent): Promise<boolean> {
    if (event.left === undefined || event.top === undefined) return false
    try {
      const found = await front.client.send('Browser.getWindowForTarget', { targetId: front.targetId }) as { bounds?: { left?: unknown; top?: unknown } } | undefined
      const left = found?.bounds?.left
      const top = found?.bounds?.top
      return typeof left === 'number' && typeof top === 'number' &&
        Math.abs(left - event.left) <= QUIET_FRONT_SLACK && Math.abs(top - event.top) <= QUIET_FRONT_SLACK
    } catch {
      return false
    }
  }

  /** Nothing can tell when the person activates the window, so a waiting hidden page comes to the front now. */
  private sendQuietFront(): void {
    const front = this.quietFront
    this.quietFront = undefined
    if (front !== undefined) void front.client.send('Page.bringToFront', {}, front.session).catch(() => undefined)
  }

  protected stopForeground(): void {
    this.foreground?.stop()
    this.foreground = undefined
  }

  /** Move a window onto the primary display (it holds the origin), sized to fit when its page can say so, without activating it. */
  private async moveOnScreen(client: CdpClient, windowId: number, session?: string): Promise<WindowGeometry | undefined> {
    await client.send('Browser.setWindowBounds', { windowId, bounds: { left: QUIET_REVEAL_INSET, top: QUIET_REVEAL_INSET } })
    const g = session === undefined ? undefined : await windowGeometry(client, session)
    if (g !== undefined && (g.ow > g.sw - QUIET_REVEAL_INSET || g.oh > g.sh - QUIET_REVEAL_INSET)) {
      await client.send('Browser.setWindowBounds', { windowId, bounds: {
        width: Math.min(g.ow, g.sw - QUIET_REVEAL_INSET), height: Math.min(g.oh, g.sh - QUIET_REVEAL_INSET) } })
    }
    return g
  }

  /**
   * Move a window quiet mode parked onto the primary display. Quiet tabs open in the background, so
   * the window may be showing an earlier tab: a person's own selection brings the page to the front.
   * `Page.bringToFront` activates the window, so for a takeover of a hidden page it waits until the
   * person activates the revealed window (where nothing watches the foreground, it is sent at once).
   * From then on the window is the person's and quiet mode never moves it.
   * @returns whether a parked window was moved.
   */
  async revealQuietWindow(handle: ElectronViewHandle, options?: QuietRevealOptions): Promise<boolean> {
    const view = this.views.get(handle.id)
    const targetId = view === undefined ? undefined : this.sessions.get(view.session)
    if ((this.quietParked.size === 0 && this.quietRevealed.size === 0) || view === undefined || targetId === undefined) return false
    try {
      // Asked of the browser by target id: the view's own command path would replace a closed page with a blank one.
      const found = await view.client.send('Browser.getWindowForTarget', { targetId }) as { windowId?: unknown } | undefined
      if (typeof found?.windowId !== 'number') return false
      const parked = this.quietParked.delete(found.windowId)
      if (!parked && !this.quietRevealed.has(found.windowId)) return false
      // A window already revealed (a skipped takeover, retried) stays where the person has it; only its tab is selected.
      const g = parked ? await this.moveOnScreen(view.client, found.windowId, view.session) : await windowGeometry(view.client, view.session)
      this.quietRevealed.add(found.windowId)
      if (options?.select === true) await view.client.send('Page.bringToFront', {}, view.session)
      else if (g?.hidden === true) {
        const front = { client: view.client, session: view.session, targetId }
        this.quietFront = front
        options?.until?.addEventListener('abort', () => {
          if (this.quietFront !== front) return
          this.quietFront = undefined
          if (!this.quietWatched()) this.stopForeground()
        }, { once: true })
        this.watchQuietFocus(view.client)
      }
      if (!this.quietWatched()) this.stopForeground()
      return parked
    } catch {
      // The page went away; the command that selected it reports that itself.
      return false
    }
  }

  private rememberTarget(client: CdpClient, targetId: string, viewId: string): void {
    let targets = this.createdTargets.get(client)
    if (!targets) { targets = new Map(); this.createdTargets.set(client, targets) }
    targets.set(targetId, viewId as BrowserTabWireId)
  }

}

/**
 * Probe for a browser the human already has open with a debugging port.
 *
 * Chromium exposes CDP only when it was STARTED with --remote-debugging-port, so an already-running Edge
 * cannot be attached unless it was launched that way. Attaching is therefore opt-in: this probe answers
 * "is there something to attach to right now", and the caller decides whether to use it.
 * @param port - the debugging port to try (default 9222).
 * @param timeoutMs - how long to wait for the endpoint.
 * @returns the browser banner when an endpoint answers, undefined otherwise.
 */
export async function probeAttach(port: number = CDP_DEFAULT_ATTACH_PORT, timeoutMs: number = CDP_ATTACH_PROBE_TIMEOUT_MS): Promise<string | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await fetch(cdpVersionUrl(port), { signal: controller.signal })
    if (!response.ok) return undefined
    const body = await response.json() as { Browser?: unknown }
    return typeof body.Browser === 'string' ? body.Browser : 'unknown'
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
