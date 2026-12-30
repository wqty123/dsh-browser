/**
 * Ambient declaration for the `electron` module used by the self-hosted
 * browser host (`host-main.ts`). The electron package is a bundled runtime
 * dependency, but its type definitions can be absent when the published
 * `src/` is typechecked standalone; this shim keeps typechecking
 * self-contained.
 * @module dsh-browser/types/electron-shim
 */

declare module 'electron' {
  export interface WebContentsDebugger {
    attach(version: string): void
    detach(): void
    sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>
    on(event: 'message', listener: (event: unknown, method: string, params: unknown) => void): void
  }
  export interface DownloadItem {
    setSavePath(path: string): void
    getSavePath(): string
    getFilename(): string
    getReceivedBytes(): number
    getTotalBytes(): number
    on(event: 'updated', listener: (event: unknown, state: 'progressing' | 'interrupted') => void): void
    once(event: 'done', listener: (event: unknown, state: 'completed' | 'cancelled' | 'interrupted') => void): void
  }
  export interface Cookie {
    domain: string
    path: string
    secure: boolean
    httpOnly: boolean
    name: string
    value: string
    expirationDate?: number
  }
  export interface CookieSetter {
    url: string
    name: string
    value: string
    domain?: string
    path?: string
    secure?: boolean
    httpOnly?: boolean
    expirationDate?: number
  }
  export interface Session {
    getPreloads(): string[]
    setPreloads(preloads: string[]): void
    getUserAgent(): string
    setUserAgent(userAgent: string): void
    setPermissionCheckHandler(handler: (contents: WebContents | null, permission: string, requestingOrigin?: string, details?: Record<string, unknown>) => boolean): void
    setPermissionRequestHandler(handler: (contents: WebContents, permission: string, callback: (allowed: boolean) => void, details?: Record<string, unknown>) => void): void
    once(event: 'will-download', listener: (event: Event, item: DownloadItem, contents: WebContents) => void): void
    on(event: 'will-download', listener: (event: Event, item: DownloadItem, contents: WebContents) => void): void
    readonly cookies: {
      get(filter: Record<string, unknown>): Promise<Cookie[]>
      set(details: CookieSetter): Promise<void>
    }
  }
  export interface NativeImage {
    toPNG(): Buffer
    toJPEG(quality: number): Buffer
    getSize(): { width: number; height: number }
    resize(options: { width?: number; height?: number }): NativeImage
  }
  export interface WebFrameMain {
    readonly processId: number
    executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  }
  export interface WebContents {
    readonly mainFrame: WebFrameMain
    readonly id: number
    readonly debugger: WebContentsDebugger
    readonly session: Session
    close(options?: { waitForBeforeUnload?: boolean }): void
    isDestroyed(): boolean
    forcefullyCrashRenderer(): void
    downloadURL(url: string): void
    capturePage(): Promise<NativeImage>
    loadURL(url: string): Promise<void>
    loadFile(path: string): Promise<void>
    send(channel: string, payload: unknown): void
    focus(): void
    isFocused(): boolean
    executeJavaScript(code: string): Promise<unknown>
    setWindowOpenHandler(handler: (details: { url: string; features?: string; frameName?: string; disposition?: string }) => { action: 'deny' } | { action: 'allow'; outlivesOpener?: boolean; overrideBrowserWindowOptions?: Record<string, unknown> }): void
    getTitle(): string
    getURL(): string
    isLoading(): boolean
    isCurrentlyAudible(): boolean
    isAudioMuted(): boolean
    setAudioMuted(muted: boolean): void
    stop(): void
    canGoBack(): boolean
    canGoForward(): boolean
    findInPage(text: string, options?: { forward?: boolean; findNext?: boolean }): number
    stopFindInPage(action: 'clearSelection' | 'keepSelection' | 'activateSelection'): void
    getZoomLevel(): number
    setZoomLevel(level: number): void
    getZoomFactor(): number
    setZoomFactor(factor: number): void
    copyImageAt(x: number, y: number): void
    on(event: 'ipc-message', listener: (event: unknown, channel: string, ...args: unknown[]) => void): this
    on(event: 'context-menu', listener: (event: unknown, params: { selectionText: string; mediaType: string; srcURL: string; linkURL: string; x: number; y: number; frame?: WebFrameMain | null }) => void): this
    // Windows keyboard focus routing: clicks reach any view, but keyboard
    // events go only to the focused webContents (electron#28163). `input` is
    // the raw input event; only its `type` is consumed here.
    on(event: 'input-event', listener: (event: { preventDefault(): void }, input: { type: string }) => void): this
    on(event: 'before-input-event', listener: (event: { preventDefault(): void }, input: { type: string; key?: string; control?: boolean; meta?: boolean; alt?: boolean; shift?: boolean }) => void): this
    on(event: 'page-title-updated' | 'did-navigate' | 'did-navigate-in-page' | 'did-start-loading' | 'did-stop-loading' | 'media-started-playing' | 'media-paused' | 'dom-ready' | 'did-fail-load' | 'render-process-gone' | 'unresponsive' | 'will-prevent-unload' | 'destroyed' | 'will-navigate' | 'did-create-window', listener: (event: unknown, ...args: unknown[]) => void): this
    on(event: string, listener: (event: unknown, ...args: unknown[]) => void): this
  }
  export interface WebContentsView {
    setBackgroundColor(color: string): void
    readonly webContents: WebContents
    setBounds(bounds: { x: number; y: number; width: number; height: number }): void
    setVisible(visible: boolean): void
    getVisible(): boolean
    getBounds(): { x: number; y: number; width: number; height: number }
  }
  export interface BrowserWindow {
    readonly webContents: WebContents
    readonly contentView: {
      addChildView(view: WebContentsView): void
      removeChildView(view: WebContentsView): void
      readonly children: WebContentsView[]
    }
    getContentSize(): [number, number]
    getBounds(): { x: number; y: number; width: number; height: number }
    getNormalBounds(): { x: number; y: number; width: number; height: number }
    isMaximized(): boolean
    maximize(): void
    isVisible(): boolean
    isMinimized(): boolean
    isFocused(): boolean
    show(): void
    /**
     * Show the window without activating the application or taking keyboard focus.
     *
     * Not in the type definitions of older Electron releases, but present since Electron 2 —
     * quiet mode (`ui.quiet`) depends on it to give a view a display surface without stealing
     * the foreground.
     */
    showInactive(): void
    restore(): void
    focus(): void
    moveTop(): void
    close(): void
    setTitle(title: string): void
    getOpacity(): number
    setOpacity(opacity: number): void
    setSkipTaskbar(skip: boolean): void
    setFocusable(focusable: boolean): void
    on(event: 'closed', listener: () => void): this
    on(event: 'resize' | 'move' | 'maximize' | 'unmaximize', listener: () => void): this
    on(event: 'close', listener: (event: { preventDefault(): void }) => void): this
    on(event: 'focus', listener: () => void): this
    on(event: 'app-command', listener: (event: unknown, command: string) => void): this
    off(event: 'closed', listener: () => void): this
    off(event: 'resize', listener: () => void): this
    off(event: 'focus', listener: () => void): this
  }
  export const app: {
    readonly commandLine: {
      getSwitchValue(name: string): string
      appendSwitch(name: string, value?: string): void
    }
    on(event: 'web-contents-created', listener: (event: unknown, contents: WebContents) => void): void
    on(event: 'certificate-error', listener: (event: { preventDefault(): void }, contents: WebContents, url: string, error: string, certificate: unknown, callback: (trusted: boolean) => void, isMainFrame?: boolean) => void): void
    quit(): void
    whenReady(): Promise<void>
    exit(code?: number): void
    getPath(name: string): string
    setPath(name: string, path: string): void
  }
  export const session: { readonly defaultSession: Session }
  export const net: {
    request(options: Record<string, unknown>): unknown
  }

  export const dialog: {
    showMessageBoxSync(window: unknown, options: Record<string, unknown>): number
    showMessageBox(window: unknown, options: Record<string, unknown>): Promise<{ response: number }>
  }
  export const shell: {
    openExternal(url: string): Promise<void>
    showItemInFolder(path: string): void
  }
  export interface MenuTemplateItem {
    type?: 'separator'
    role?: string
    label?: string
    id?: string
    click?: () => void
    enabled?: boolean
    submenu?: MenuTemplateItem[]
  }
  export const Menu: {
    buildFromTemplate(template: MenuTemplateItem[]): { popup(): void }
    setApplicationMenu(menu: { popup(): void }): void
  }
  export const screen: {
    getDisplayMatching(rect: { x: number; y: number; width: number; height: number }): {
      workArea: { x: number; y: number; width: number; height: number }
    }
  }
  export const ClipboardItem: new (items: Record<string, Blob>) => unknown
  export const clipboard: {
    writeText(text: string): void
    write(items: unknown[]): Promise<void>
  }
  export interface BrowserWindowConstructor {
    new(options?: Record<string, unknown>): BrowserWindow
  }
  export interface WebContentsViewConstructor {
    new(options?: Record<string, unknown>): WebContentsView
  }
  export const BrowserWindow: BrowserWindowConstructor
  export const WebContentsView: WebContentsViewConstructor
}
