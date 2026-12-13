/**
 * Built-in Electron autofill host: the in-page dropdown backend running inside the
 * Electron child process. Talks to the local credential vault directly (same machine,
 * same files as the plugin host), drives one banner in the window toolbar, and keeps
 * plaintext out of everything the toolbar or the page can passively observe.
 * @module dsh-browser/browser-electron/autofill-host
 */
import { randomUUID } from 'node:crypto'
import { openCredentialVault, type CredentialVault } from '../host/credential-vault.ts'
import { candidateAllowed, isAutofillProfileKind, openAutofillProfile, type AutofillProfileKind, type AutofillProfileStore } from '../host/autofill-profile.ts'
import { generateStrongPassword } from '../host/password-generator.ts'
import { rememberSubmittedUsername, recalledUsername } from '../browser/credential-pairing.ts'
import { autofillInpageScript } from '../browser/autofill-inpage-script.ts'
import { otpauthSecret } from '../client/browser/otpauth-offers.ts'

const BANNER_TTL_MS = 2 * 60_000

export interface AutofillViewContext {
  readonly viewId: string
  readonly windowId: string
  /** Trusted URL read off the view's webContents, never the page's own claim. */
  readonly url: string
}

interface PendingBanner {
  readonly id: string
  readonly windowId: string
  readonly viewId: string
  readonly kind: 'save' | 'update' | 'otpauth'
  readonly origin: string
  readonly username: string
  readonly credentialId?: string
  password: string
  totpSecret: string
  readonly expiresAt: number
}

export interface AutofillHostDeps {
  readonly openVault?: () => Promise<CredentialVault>
  readonly openProfile?: () => AutofillProfileStore
  /** Evaluate an expression in one view's page (fire-and-forget). */
  readonly evaluate: (viewId: string, expression: string) => void
  /** Push one banner object (or null to clear) to a window's toolbar. */
  readonly showBanner: (windowId: string, banner: Record<string, unknown> | null) => void
  readonly log?: (line: string) => void
}

function originOf(url: string): string | undefined {
  try {
    if (!/^https?:\/\//iu.test(url)) return undefined
    return new URL(url).origin
  } catch { return undefined }
}

export interface ElectronShellDeps {
  /** Resolve one view's webContents by id (undefined when the view is gone). */
  readonly viewContents: (viewId: string) => { readonly debugger: { readonly sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown> } } | undefined
  /** Push one banner object (or null) to a window's toolbar webContents. */
  readonly toolbarSend: (windowId: string, channel: string, banner: Record<string, unknown> | null) => void
  readonly log?: (line: string) => void
}

/** Wire the autofill host against the child process's view/window lookup. */
export function wireElectronAutofill(shellDeps: ElectronShellDeps): ElectronAutofillHost {
  return new ElectronAutofillHost({
    evaluate: (viewId, expression) => {
      const contents = shellDeps.viewContents(viewId)
      if (contents !== undefined) void contents.debugger.sendCommand('Runtime.evaluate', { expression, returnByValue: true }).catch(() => {})
    },
    showBanner: (windowId, banner) => shellDeps.toolbarSend(windowId, 'credential-banner', banner),
    ...(shellDeps.log === undefined ? {} : { log: shellDeps.log }),
  })
}

interface ToolbarWindowLike {
  readonly windowId: string
  readonly visibleViewId: string | undefined
  readonly views: ReadonlyMap<string, { readonly webContentsView: { readonly webContents: { readonly getURL: () => string } } }>
}

/** Toolbar 'credential-banner' answers and the quick-fill key, local to the child process. */
export function autofillToolbarAction(host: ElectronAutofillHost, win: ToolbarWindowLike, action: string, payload: Record<string, unknown>): boolean {
  if (action === 'credential-banner') {
    void host.bannerAction(win.windowId, payload)
    return true
  }
  if (action === 'credential-fill') {
    const viewId = win.visibleViewId
    const entry = viewId === undefined ? undefined : win.views.get(viewId)
    if (viewId !== undefined && entry !== undefined) {
      void host.fillActive({ viewId, windowId: win.windowId, url: entry.webContentsView.webContents.getURL() })
    }
    return true
  }
  return false
}

export class ElectronAutofillHost {
  private readonly deps: Required<Omit<AutofillHostDeps, 'log' | 'openVault' | 'openProfile'>> & { readonly openVault: () => Promise<CredentialVault>; readonly openProfile: () => AutofillProfileStore; readonly log: (line: string) => void }
  private readonly tokens = new Map<string, string>()
  private readonly banners = new Map<string, PendingBanner>()
  private readonly bannerByWindow = new Map<string, string>()

  constructor(deps: AutofillHostDeps) {
    this.deps = {
      openVault: deps.openVault ?? (() => openCredentialVault()),
      openProfile: deps.openProfile ?? (() => openAutofillProfile()),
      evaluate: deps.evaluate,
      showBanner: deps.showBanner,
      log: deps.log ?? (() => {}),
    }
  }

  /** In-page source + token for one view, installed before its first navigation. */
  install(viewId: string): { readonly source: string; readonly token: string } {
    let token = this.tokens.get(viewId)
    if (token === undefined) {
      token = randomUUID()
      this.tokens.set(viewId, token)
    }
    return { source: autofillInpageScript({ transport: 'binding', token, capture: 'full' }), token }
  }

  /** CDP install of the in-page script into one view, best-effort like the stealth guard. */
  attachView(viewId: string, sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown>): void {
    const install = this.install(viewId)
    void (async () => {
      try {
        await sendCommand('Page.enable')
        await sendCommand('Runtime.enable')
        await sendCommand('Runtime.addBinding', { name: '__dshBrowserAutofill' })
        await sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: install.source })
      } catch { /* autofill is best-effort */ }
    })()
  }

  /** Route one CDP debugger event; returns true when it carried an autofill binding call. */
  handleDebuggerEvent(context: AutofillViewContext, method: string, params: unknown): boolean {
    if (method !== 'Runtime.bindingCalled' || (params as { name?: unknown } | null)?.name !== '__dshBrowserAutofill') return false
    const payload = (params as { payload?: unknown }).payload
    if (typeof payload !== 'string' || payload.length >= 65536) return true
    try {
      const message = JSON.parse(payload) as Record<string, unknown>
      if (message !== null && typeof message === 'object' && !Array.isArray(message)) void this.handleMessage(context, message)
    } catch { /* malformed binding payloads are ignored */ }
    return true
  }

  dropView(viewId: string): void {
    this.tokens.delete(viewId)
    for (const [id, banner] of this.banners) {
      if (banner.viewId === viewId) this.clearBanner(id)
    }
  }

  private deliver(viewId: string, message: Record<string, unknown>): void {
    const expression = `window.__dshAutofillDeliver && window.__dshAutofillDeliver(${JSON.stringify(JSON.stringify(message))})`
    this.deps.evaluate(viewId, expression)
  }

  private clearBanner(id: string): void {
    const banner = this.banners.get(id)
    if (banner === undefined) return
    banner.password = ''
    banner.totpSecret = ''
    this.banners.delete(id)
    if (this.bannerByWindow.get(banner.windowId) === id) {
      this.bannerByWindow.delete(banner.windowId)
      this.deps.showBanner(banner.windowId, null)
    }
  }

  private publishBanner(banner: PendingBanner): void {
    const previous = this.bannerByWindow.get(banner.windowId)
    if (previous !== undefined) this.clearBanner(previous)
    this.banners.set(banner.id, banner)
    this.bannerByWindow.set(banner.windowId, banner.id)
    this.deps.showBanner(banner.windowId, {
      id: banner.id,
      kind: banner.kind,
      origin: banner.origin,
      username: banner.username,
    })
    const timer = setTimeout(() => { this.clearBanner(banner.id) }, BANNER_TTL_MS)
    if (typeof timer.unref === 'function') timer.unref()
  }

  private async newBanner(view: AutofillViewContext, kind: PendingBanner['kind'], origin: string, username: string, secrets: { password?: string; totpSecret?: string }, credentialId?: string): Promise<void> {
    const banner: PendingBanner = {
      id: randomUUID(),
      windowId: view.windowId,
      viewId: view.viewId,
      kind,
      origin,
      username,
      ...(credentialId === undefined ? {} : { credentialId }),
      password: secrets.password ?? '',
      totpSecret: secrets.totpSecret ?? '',
      expiresAt: Date.now() + BANNER_TTL_MS,
    }
    this.publishBanner(banner)
  }

  /** Handle one validated binding payload out of a view's page. */
  async handleMessage(view: AutofillViewContext, payload: Record<string, unknown>): Promise<void> {
    const token = this.tokens.get(view.viewId)
    if (token === undefined || payload.token !== token) return
    const origin = originOf(view.url)
    const kind = typeof payload.kind === 'string' ? payload.kind : ''
    const requestId = Number.isSafeInteger(payload.requestId) ? Number(payload.requestId) : 0
    try {
      if (kind === 'query' && payload.context === 'profile' && isAutofillProfileKind(payload.profileKind)) {
        const rows = this.deps.openProfile().list(payload.profileKind, { limit: 20 })
        this.deliver(view.viewId, {
          kind: 'profile',
          requestId,
          token,
          entries: rows.map(row => ({ id: row.id, value: row.value })),
        })
        return
      }
      if (kind === 'profile-record' && Array.isArray(payload.entries)) {
        const profile = this.deps.openProfile()
        for (const candidate of payload.entries.slice(0, 100)) {
          if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue
          const row = candidate as Record<string, unknown>
          if (typeof row.kind !== 'string' || typeof row.value !== 'string') continue
          const metadata = {
            kind: row.kind,
            value: row.value,
            ...typeof row.inputType === 'string' ? { inputType: row.inputType } : {},
            ...typeof row.autocomplete === 'string' ? { autocomplete: row.autocomplete } : {},
            ...row.otp === true ? { otp: true } : {},
            ...row.payment === true ? { payment: true } : {},
            ...row.sensitiveForm === true ? { sensitiveForm: true } : {},
          }
          if (!candidateAllowed(metadata)) continue
          try { profile.record(row.kind as AutofillProfileKind, row.value) } catch { /* one bad value never blocks the rest */ }
        }
        return
      }
      if (kind === 'profile-delete' && typeof payload.id === 'string' && payload.id !== '') {
        this.deps.openProfile().remove(payload.id)
        return
      }
      const vault = await this.deps.openVault()
      if (kind === 'query' && payload.context === 'login') {
        if (origin === undefined) return
        const rows = vault.listRelated(origin)
        this.deliver(view.viewId, {
          kind: 'accounts',
          requestId,
          token,
          accounts: rows.map(row => ({ id: row.id, username: row.username, origin: row.origin, matchKind: row.matchKind === 'related' ? 'related' : 'exact' })),
        })
        return
      }
      if (kind === 'query' && payload.context === 'otp') {
        if (origin === undefined) return
        const rows = vault.listRelated(origin)
        // A live second factor never crosses into a sibling site: exact origin only.
        const exact = rows.find(row => row.hasTotp === true && row.matchKind !== 'related')
        if (exact === undefined) {
          this.deliver(view.viewId, { kind: 'totp', requestId, token, code: '' })
          return
        }
        try {
          const totp = await vault.totp(exact.id)
          this.deliver(view.viewId, { kind: 'totp', requestId, token, code: totp.code, remaining: totp.remainingSeconds, period: totp.period, username: exact.username })
        } catch {
          this.deliver(view.viewId, { kind: 'totp', requestId, token, code: '' })
        }
        return
      }
      if (kind === 'fill' && typeof payload.id === 'string') {
        if (origin === undefined) return
        try {
          const credential = await vault.use(String(payload.id), origin)
          this.deliver(view.viewId, { kind: 'fill', requestId, token, username: credential.username, password: credential.password, origin })
          credential.password = ''
        } catch (error) { this.deps.log(`autofill fill refused: ${String(error)}`) }
        return
      }
      if (kind === 'strong-password') {
        this.deliver(view.viewId, { kind: 'strong-password', requestId, token, password: generateStrongPassword() })
        return
      }
      if (kind === 'capture' && typeof payload.username === 'string' && typeof payload.password === 'string'
        && payload.username.trim() !== '' && payload.password !== '' && payload.username.length <= 512 && payload.password.length <= 1024) {
        if (origin === undefined) return
        const username = payload.username.trim()
        const existing = vault.list(origin).find(row => row.username === username)
        await this.newBanner(view, existing === undefined ? 'save' : 'update', origin, username, { password: payload.password }, existing?.id)
        return
      }
      if (kind === 'capture-username' && typeof payload.username === 'string') {
        if (origin === undefined) return
        rememberSubmittedUsername('electron', origin, payload.username)
        return
      }
      if (kind === 'capture-password' && typeof payload.password === 'string' && payload.password !== '' && payload.password.length <= 1024) {
        if (origin === undefined) return
        const username = recalledUsername('electron', origin)
        if (username === undefined) return
        const existing = vault.list(origin).find(row => row.username === username)
        await this.newBanner(view, existing === undefined ? 'save' : 'update', origin, username, { password: payload.password }, existing?.id)
        return
      }
      if (kind === 'otpauth' && typeof payload.uri === 'string' && payload.uri.length < 2048) {
        if (origin === undefined) return
        const secret = otpauthSecret(payload.uri)
        if (secret === undefined) return
        const rows = vault.list(origin)
        if (rows.length === 0) return
        // Never silently replace an existing second factor; with several accounts and no
        // way to know which one is being configured, only a codeless account qualifies.
        const target = rows.find(row => row.hasTotp !== true)
        if (target === undefined) return
        await this.newBanner(view, 'otpauth', origin, target.username, { totpSecret: secret }, target.id)
        return
      }
    } catch (error) {
      this.deps.log(`autofill host error: ${String(error)}`)
    }
  }

  /** Toolbar key icon: fill the best matching account into the window's active view. */
  async fillActive(view: AutofillViewContext): Promise<void> {
    const origin = originOf(view.url)
    if (origin === undefined) return
    try {
      const vault = await this.deps.openVault()
      const rows = vault.listRelated(origin)
      // Secrets only ever fill into their exact origin, even from the toolbar key.
      const exact = rows.find(row => row.matchKind !== 'related')
      if (exact === undefined) return
      const credential = await vault.use(exact.id, origin)
      const token = this.tokens.get(view.viewId) ?? ''
      this.deliver(view.viewId, { kind: 'fill', requestId: 0, token, username: credential.username, password: credential.password, origin })
      credential.password = ''
    } catch (error) {
      this.deps.log(`autofill toolbar fill failed: ${String(error)}`)
    }
  }

  /** Toolbar banner buttons; returns true when the action belonged to a credential banner. */
  async bannerAction(windowId: string, payload: Record<string, unknown>): Promise<boolean> {
    const id = String(payload.id ?? '')
    const choice = String(payload.choice ?? '')
    const banner = this.banners.get(id)
    if (banner === undefined || banner.windowId !== windowId) return false
    try {
      if (choice === 'confirm') {
        const vault = await this.deps.openVault()
        if (banner.kind === 'save' && banner.password !== '') {
          await vault.add({ origin: banner.origin, username: banner.username, password: banner.password })
        } else if (banner.kind === 'update' && banner.credentialId !== undefined && banner.password !== '') {
          await vault.update(banner.credentialId, { password: banner.password })
        } else if (banner.kind === 'otpauth' && banner.credentialId !== undefined && banner.totpSecret !== '') {
          await vault.update(banner.credentialId, { totpSecret: banner.totpSecret })
        }
      }
    } catch (error) {
      this.deps.log(`autofill banner action failed: ${String(error)}`)
    } finally {
      this.clearBanner(id)
    }
    return true
  }
}
