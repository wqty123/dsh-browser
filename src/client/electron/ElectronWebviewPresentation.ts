/** Electron tag DOM inside a Sidebar-owned, stable content container. */
import type { DesktopBrowserReservation } from '../../types.ts'
import type { BrowserPresentation } from '../view/BrowserPresentation.ts'
import css from '../view/Browser.module.css'
import { occlusionSamplePoints, webviewOccluded } from './webview-occlusion.ts'
import { clampZoom } from '../../browser/zoom-range.ts'

/** The Electron tag API used by its navigation provider. */
export interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>
  executeJavaScript(source: string): Promise<unknown>
  getURL(): string
  getTitle(): string
  canGoBack(): boolean
  canGoForward(): boolean
  clearHistory(): void
  goBack(): void
  goForward(): void
  reload(): void
  stop(): void
  isLoading(): boolean
  getWebContentsId?(): number
  getZoomFactor(): number
  setZoomFactor(factor: number): void
  setUserAgent?(userAgent: string): void
  findInPage?(text: string, options?: { forward?: boolean; findNext?: boolean }): number
  stopFindInPage?(action: 'clearSelection' | 'keepSelection' | 'activateSelection'): void
}

/** Physical attachment notifications; hiding a retained Sidebar body emits neither. */
export interface ElectronPresentationEvents {
  readonly mounted: () => void
  readonly unmounted: () => void
}

/** Owns tag creation and attachment, without measuring or following another element. */
export class ElectronWebviewPresentation implements BrowserPresentation {
  /** Host attribute changes that can open, move or close a cover over the guest. */
  static readonly occlusionAttributes = ['class', 'style', 'hidden', 'open', 'aria-hidden', 'inert']
  private element: WebviewElement | undefined
  private host: HTMLElement | undefined
  private userZoomFactor = 1
  private appliedUserZoomFactor = 1
  private zoomRevision = 0
  private occlusionObserver: MutationObserver | undefined
  private occlusionResizer: ResizeObserver | undefined
  private occlusionBaseline: ReadonlySet<Element> | undefined
  private occlusionQueued = false
  private readonly queueOcclusionCheck = (): void => {
    if (this.occlusionQueued) return
    this.occlusionQueued = true
    requestAnimationFrame(() => {
      this.occlusionQueued = false
      this.syncOcclusion()
    })
  }
  private scaleQuery: MediaQueryList | undefined
  private readonly ready = (): void => { void this.syncZoom() }
  private readonly scaleChanged = (): void => {
    this.watchScale()
    void this.syncZoom()
  }
  private readonly events: ElectronPresentationEvents
  constructor(events: ElectronPresentationEvents) {
    this.events = events
  }

  /** @param viewportId - committed content container. @returns ends attachment and releases its guest. */
  mount(viewportId: string): () => void {
    const host = document.getElementById(viewportId)
    if (host === null) throw new Error('Electron presentation: content container is not mounted')
    if (this.host !== undefined) this.events.unmounted()
    this.host = host
    this.watchScale()
    this.events.mounted()
    return () => {
      if (this.host !== host) return
      this.events.unmounted()
      this.unwatchScale()
      this.host = undefined
    }
  }

  /**
   * Configure a detached webview for an approved guest reservation.
   * @param reservation - main-approved partition and bootstrap lease.
   * @returns a detached, configured webview.
   */
  createElement(reservation: DesktopBrowserReservation): WebviewElement {
    const element = document.createElement('webview') as WebviewElement
    element.className = css.webview as string
    element.dataset.sidebarBrowserFrame = 'webview'
    element.setAttribute('name', reservation.lease)
    element.setAttribute('partition', reservation.partition)
    element.setAttribute('allowpopups', '')
    element.setAttribute('src', 'about:blank#' + reservation.lease)
    return element
  }

  /**
   * Attach a prepared guest, removing any previous guest DOM from the container.
   * @param element - configured guest with its navigation listeners already installed.
   * @throws when no content container is mounted.
   */
  present(element: WebviewElement): void {
    if (this.host === undefined) throw new Error('Electron presentation: cannot attach without a content container')
    this.clear()
    // Sample before inserting the guest. A persistent host layout element can hit-test over
    // the sidebar in DSH 0.3.0; because the guest paints above host DOM, those hits otherwise
    // look exactly like a modal and keep the loaded page permanently hidden.
    const hostRect = this.host.getBoundingClientRect()
    const baseline = hostRect.width > 0 && hostRect.height > 0
      ? new Set(occlusionSamplePoints(hostRect).map(([x, y]) => document.elementFromPoint(x, y)).filter((top): top is Element => top !== null))
      : undefined
    this.element = element
    element.addEventListener('dom-ready', this.ready)
    this.host.append(element)
    this.startOcclusionWatch(baseline)
  }

  /**
   * Set the guest element's accessible label.
   * @param title - observed document title.
   */
  show(title: string): void {
    this.element?.setAttribute('aria-label', title)
  }

  /** Set the user-controlled zoom multiplier, preserving the device-pixel-ratio correction. */
  setUserZoomFactor(factor: number): void {
    this.userZoomFactor = clampZoom(factor)
    const element = this.element
    if (element !== undefined && Math.abs(this.appliedUserZoomFactor - this.userZoomFactor) > 0.001) {
      try {
        element.setZoomFactor(element.getZoomFactor() * this.userZoomFactor / this.appliedUserZoomFactor)
      } catch { /* A guest that is not ready yet is corrected by dom-ready. */ }
    }
    this.appliedUserZoomFactor = this.userZoomFactor
    void this.syncZoom()
  }

  /** Destroy only the guest DOM; a replacement may use the same mounted container. */
  clear(): void {
    this.zoomRevision++
    this.stopOcclusionWatch()
    this.element?.removeEventListener('dom-ready', this.ready)
    this.element?.remove()
    this.element = undefined
  }

  /** Destroy the guest DOM and release its content container. */
  dispose(): void {
    this.clear()
    this.unwatchScale()
    this.host = undefined
  }

  /**
   * A <webview> guest paints above every element in the host document: DOM
   * z-index cannot cover it, so a modal or menu rendered over the sidebar
   * area would sit under the guest. Watch the host for overlay, layout and
   * resize changes — there is no interval poll — and hide the guest while
   * any sampled point of its box is covered, restoring it when the cover
   * clears.
   */
  private startOcclusionWatch(baseline?: ReadonlySet<Element>): void {
    this.stopOcclusionWatch()
    const element = this.element
    if (element === undefined) return
    this.occlusionBaseline = baseline
    this.occlusionObserver = new MutationObserver(mutations => {
      // The guest's own attribute writes (the visibility this sets) must not
      // requeue a check; every other host change can open or move a cover.
      if (mutations.every(mutation => mutation.target === element)) return
      this.queueOcclusionCheck()
    })
    this.occlusionObserver.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ElectronWebviewPresentation.occlusionAttributes,
    })
    this.occlusionResizer = new ResizeObserver(this.queueOcclusionCheck)
    this.occlusionResizer.observe(element)
    window.addEventListener('resize', this.queueOcclusionCheck)
    this.queueOcclusionCheck()
  }

  private stopOcclusionWatch(): void {
    this.occlusionObserver?.disconnect()
    this.occlusionObserver = undefined
    this.occlusionResizer?.disconnect()
    this.occlusionResizer = undefined
    window.removeEventListener('resize', this.queueOcclusionCheck)
    this.occlusionBaseline = undefined
    this.occlusionQueued = false
  }

  private syncOcclusion(): void {
    const element = this.element
    if (element === undefined) {
      this.stopOcclusionWatch()
      return
    }
    const rect = element.getBoundingClientRect()
    const tops = rect.width > 0 && rect.height > 0
      ? occlusionSamplePoints(rect).map(([x, y]) => document.elementFromPoint(x, y))
      : []
    // If the host had no layout box when the guest was inserted, fall back to the first
    // laid-out state. That is less precise than pre-insertion sampling, but still separates
    // the persistent host layout from covers that appear afterwards.
    if (this.occlusionBaseline === undefined && rect.width > 0 && rect.height > 0) {
      this.occlusionBaseline = new Set(tops.filter((top): top is Element => top !== null))
    }
    const baseline = this.occlusionBaseline
    const visibility = webviewOccluded(element, tops, rect, top => baseline?.has(top) === true) ? 'hidden' : ''
    if (element.style.visibility !== visibility) element.style.visibility = visibility
  }

  private watchScale(): void {
    this.unwatchScale()
    this.scaleQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    this.scaleQuery.addEventListener('change', this.scaleChanged)
  }

  private unwatchScale(): void {
    this.scaleQuery?.removeEventListener('change', this.scaleChanged)
    this.scaleQuery = undefined
  }

  private async syncZoom(): Promise<void> {
    const element = this.element
    if (element === undefined) return
    const revision = ++this.zoomRevision
    try {
      const guestRatio = await element.executeJavaScript('window.devicePixelRatio')
      if (this.element !== element || revision !== this.zoomRevision) return
      if (typeof guestRatio !== 'number' || !Number.isFinite(guestRatio) || guestRatio <= 0) return
      const zoom = element.getZoomFactor()
      const factor = zoom * window.devicePixelRatio / guestRatio * this.userZoomFactor
      if (Math.abs(zoom - factor) > 0.0001) element.setZoomFactor(factor)
    } catch (error) {
      if (this.element === element && revision === this.zoomRevision) console.error('Electron presentation: cannot align guest zoom', error)
    }
  }
}
