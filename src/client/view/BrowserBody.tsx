/** Common browser chrome; a presentation adapter attaches the page inside its content container. */
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import {
  Button,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconLinkOutlineRegular,
  IconRefreshOutlineRegular, Tooltip,
  IconRightUpOutlineRegular,
  SHIELD_OUTLINE_PATH,
  ICON_REGULAR_STROKE,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import type { SIDEBAR_BROWSER_LOCALE_NS } from '../locales.ts'
import type { BrowserInjected } from '../browser/BrowserController.ts'
import type { BrowserInitFailure } from '../browser/initialization.ts'
import { emptyBrowserFrame } from '../browser/BrowserFrame.ts'
import { currentBrowserTarget } from '../browser/BrowserPersistence.ts'
import { resolveOmniboxInput } from '../browser/omnibox.ts'
import { searchEnginePreferences } from '../startpage/model.ts'
import type { StartPageFailure } from '../startpage/model.ts'
import type { BrowserStore } from '../browser/store.ts'
import { EngineSettingsDialog, SearchEngineMenu, ShortcutDialog, StartPage } from './StartPage.tsx'
import { TakeoverBanner } from './TakeoverBanner.tsx'
import { connectBrowserTakeover, nextTakeoverState } from '../browser/takeover-channel.ts'
import { autofillIframePage, iframePage, subscribeIframePages } from '../browser/iframe-reference.ts'
import { consumeCredentialCandidate, credentialCandidate, publishCredentialCandidate, subscribeCredentialCandidates } from '../browser/credential-candidates.ts'
import { consumeOtpauthOffer, otpauthOffer, subscribeOtpauthOffers } from '../browser/otpauth-offers.ts'
import { handleAutofillMessage } from '../browser/autofill-controller.ts'
import { useWebviewAutofill } from '../browser/webview-autofill.ts'
import { autofillInpageScript } from '../../browser/autofill-inpage-script.ts'
import { CREDENTIALS_ROUTE } from '../../../assets/browser-policy.mjs'
import { nativeViews } from '../../compat/host-features.ts'
import type { TakeoverNotice } from '../../takeover-protocol.ts'
import css from './Browser.module.css'
import { originDisplayPreference, originOf, watchDisplayPreferences, writeOriginDisplayPreference, zoomBy } from '../browser/display-preferences.ts'
import { BROWSER_POPUP_EVENT, BROWSER_SHORTCUT_EVENT, type BrowserPopupEventDetail, type BrowserShortcutEventDetail } from '../browser/chrome-events.ts'

const EMPTY_FRAME = emptyBrowserFrame()


function fillLoginScript(username: string, password: string, expectedOrigin: string): string {
  return `(() => {
    const spec = { username: ${JSON.stringify('${USERNAME}')}, password: ${JSON.stringify('${PASSWORD')} };
    spec.username = ${JSON.stringify(username)};
    spec.password = ${JSON.stringify(password)};
    if (new URL(location.href).origin !== ${JSON.stringify(expectedOrigin)}) return { filled: 0, reason: 'origin-changed' };
    const passwords = [...document.querySelectorAll('input[type="password"]')].filter(input => !input.disabled && !input.readOnly);
    if (passwords.length === 0) return { filled: 0, reason: 'password-field-not-found' };
    const passwordInput = passwords[0];
    const form = passwordInput.form || document;
    const usable = input => {
      const type = String(input.type || 'text').toLowerCase();
      return !input.disabled && !input.readOnly && !['hidden', 'password', 'checkbox', 'radio', 'submit', 'button', 'file'].includes(type);
    };
    const hint = input => [input.autocomplete, input.name, input.id, input.placeholder, input.getAttribute('aria-label')].join(' ').toLowerCase();
    const inputs = [...form.querySelectorAll('input')].filter(usable);
    const userInput = inputs.find(input => /user|email|account|login/.test(hint(input))) || inputs[0];
    const set = (input, value) => {
      if (!input) return false;
      const proto = Object.getPrototypeOf(input);
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      descriptor.set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    let filled = 0;
    if (set(userInput, spec.username)) filled += 1;
    if (set(passwordInput, spec.password)) {
      passwordInput.__dshBrowserAutofilled = true;
      const corrected = event => {
        if (event.isTrusted !== true) return;
        delete passwordInput.__dshBrowserAutofilled;
        passwordInput.removeEventListener('input', corrected, true);
      };
      passwordInput.addEventListener('input', corrected, true);
      filled += 1;
    }
    spec.password = '';
    return { filled, username: userInput !== undefined, password: true, submitted: false };
  })()`
}

interface CredentialMeta {
  readonly id: string
  readonly origin: string
  readonly username: string
}

function announceCredentialsChanged(): void {
  try {
    if (typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel('dsh-browser:credentials-changed')
    channel.postMessage('changed')
    channel.close()
  } catch { /* The save itself already succeeded. */ }
}

function CredentialSavePrompt(props: {
  readonly owner: string
  readonly pageId: string | undefined
  readonly t: BrowserBodyProps['t']
}): ReactNode {
  const { owner, pageId, t } = props
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [existing, setExisting] = useState<{ readonly candidate: string; readonly id: string | undefined }>()
  useEffect(() => subscribeCredentialCandidates(() => { setRevision(value => value + 1) }), [])
  void revision
  const candidate = credentialCandidate(owner, pageId)
  useEffect(() => {
    if (candidate === undefined) return undefined
    const remaining = candidate.createdAt + 2 * 60_000 - Date.now()
    const timer = setTimeout(() => { setRevision(value => value + 1) }, Math.max(0, remaining))
    return () => { clearTimeout(timer) }
  }, [candidate?.id, candidate?.createdAt])
  // A submission whose { origin, username } already has a saved login with a different
  // password is a password change, not a new account: the prompt becomes an update.
  useEffect(() => {
    if (candidate === undefined) { setExisting(undefined); return undefined }
    const lifetime = new AbortController()
    fetch(`${CREDENTIALS_ROUTE}?origin=${encodeURIComponent(candidate.origin)}`, { headers: { accept: 'application/json' }, signal: lifetime.signal })
      .then(async response => {
        const data = await response.json().catch(() => ({}))
        if (lifetime.signal.aborted || !response.ok || data.ok !== true || !Array.isArray(data.credentials)) return
        const match = data.credentials.find((row: { username?: string }) => row.username === candidate.username) as { id?: string } | undefined
        setExisting({ candidate: candidate.id, id: typeof match?.id === 'string' ? match.id : undefined })
      })
      .catch(() => {})
    return () => { lifetime.abort() }
  }, [candidate?.id, candidate?.origin, candidate?.username])
  if (candidate === undefined) return null

  const close = (): void => {
    consumeCredentialCandidate(candidate)
    setRevision(value => value + 1)
  }
  const save = async (): Promise<void> => {
    if (busy) return
    if (credentialCandidate(owner, pageId)?.id !== candidate.id) {
      setRevision(value => value + 1)
      return
    }
    // The lookup is keyed to the candidate it ran for: before it settles, saving is a
    // no-op rather than a guess — a stale id would overwrite the wrong account.
    if (existing === undefined || existing.candidate !== candidate.id) return
    const existingId = existing.id
    setBusy(true)
    setFailed(false)
    try {
      const body = existingId === undefined
        ? { action: 'add', origin: candidate.origin, username: candidate.username, password: candidate.password }
        : { action: 'update', id: existingId, password: candidate.password }
      const response = await fetch(CREDENTIALS_ROUTE, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data.ok !== true) throw new Error('credential save failed')
      announceCredentialsChanged()
      close()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  const displayExistingId = existing !== undefined && existing.candidate === candidate.id ? existing.id : undefined

  return (
    <div className={css.addressHint} role="status">
      <span className={css.addressHintText}>{t(displayExistingId === undefined ? 'password.savePrompt' : 'password.updatePrompt', { origin: candidate.origin, username: candidate.username })}</span>
      <button type="button" className={css.addressHintAction} disabled={busy} onClick={() => { void save() }}>{t(displayExistingId === undefined ? 'password.save' : 'password.update')}</button>
      <button type="button" className={css.addressHintAction} disabled={busy} onClick={close}>{t('password.notNow')}</button>
      {failed && <span className={css.addressHintError}>{t('password.saveFailed')}</span>}
    </div>
  )
}

function OtpauthSetupBanner(props: {
  readonly owner: string
  readonly pageId: string | undefined
  readonly t: BrowserBodyProps['t']
}): ReactNode {
  const { owner, pageId, t } = props
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => subscribeOtpauthOffers(() => { setRevision(value => value + 1) }), [])
  void revision
  const offer = otpauthOffer(owner, pageId)
  useEffect(() => {
    if (offer === undefined) return undefined
    const remaining = offer.createdAt + 2 * 60_000 - Date.now()
    const timer = setTimeout(() => { setRevision(value => value + 1) }, Math.max(0, remaining))
    return () => { clearTimeout(timer) }
  }, [offer?.id, offer?.createdAt])
  if (offer === undefined) return null

  const close = (): void => {
    consumeOtpauthOffer(offer)
    setRevision(value => value + 1)
  }
  const attach = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      const list = await fetch(`${CREDENTIALS_ROUTE}?origin=${encodeURIComponent(offer.origin)}`, { headers: { accept: 'application/json' } })
      const data = await list.json().catch(() => ({}))
      if (!list.ok || data.ok !== true || !Array.isArray(data.credentials) || data.credentials.length === 0) throw new Error('no saved login for this site')
      const capture = credentialCandidate(owner, pageId)
      const codeless = data.credentials.filter((row: { hasTotp?: boolean }) => row.hasTotp !== true)
      // Never silently replace an existing second factor, and when several accounts
      // exist prefer the one the user just signed in with on this page.
      const target = codeless.find((row: { username?: string }) => capture !== undefined && row.username === capture.username) ?? codeless[0]
      if (target === undefined) throw new Error('every saved login already has a two-factor code')
      const response = await fetch(CREDENTIALS_ROUTE, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'update', id: target.id, totpSecret: offer.secret }),
      })
      const updated = await response.json().catch(() => ({}))
      if (!response.ok || updated.ok !== true) throw new Error('totp attach failed')
      announceCredentialsChanged()
      close()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={css.addressHint} role="status">
      <span className={css.addressHintText}>{t('otpauth.offerPrompt', { origin: offer.origin })}</span>
      <button type="button" className={css.addressHintAction} disabled={busy} onClick={() => { void attach() }}>{t('otpauth.attach')}</button>
      <button type="button" className={css.addressHintAction} disabled={busy} onClick={close}>{t('password.notNow')}</button>
      {failed && <span className={css.addressHintError}>{t('otpauth.failed')}</span>}
    </div>
  )
}

function useNativeCredentialCapture(owner: string, pageId: string | undefined): void {
  useEffect(() => {
    if (pageId === undefined) return undefined
    const views = nativeViews()
    if (views === undefined) return undefined
    let stopped = false
    let armed = false
    let polling = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let armedAt = 0
    let failures = 0
    const arm = async (): Promise<void> => {
      await views.command(pageId, 'DshBrowser.armCredentialCapture', { maxWaitMs: 600_000 })
      if (stopped) {
        void views.command(pageId, 'DshBrowser.disarmCredentialCapture', {}).catch(() => {})
        return
      }
      armed = true
      armedAt = Date.now()
    }
    const tick = async (): Promise<void> => {
      if (stopped || polling) return
      polling = true
      try {
        if (!armed || Date.now() - armedAt > 300_000) await arm()
        const answer = await views.command(pageId, 'DshBrowser.pollCredentialCapture', {}) as { candidate?: unknown }
        const candidate = answer.candidate
        if (!stopped && typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)) {
          const value = candidate as { url?: unknown; username?: unknown; password?: unknown }
          if (typeof value.url === 'string' && typeof value.username === 'string' && typeof value.password === 'string') {
            publishCredentialCandidate({ owner, pageId, url: value.url, username: value.username.trim(), password: value.password })
          }
        }
        failures = 0
        if (!stopped) timer = setTimeout(() => { void tick() }, 1_000)
      } catch {
        // Navigation briefly makes the native command surface unavailable. That race must not
        // retire the pump: the isolated world keeps emitting into the native queue even while
        // one poll fails, so back off and resume instead of permanently stopping here.
        failures += 1
        if (!stopped) timer = setTimeout(() => { void tick() }, Math.min(5_000, 1_000 * failures))
      } finally {
        polling = false
      }
    }
    void tick()
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      if (armed) void views.command(pageId, 'DshBrowser.disarmCredentialCapture', {}).catch(() => {})
    }
  }, [owner, pageId])
}

function randomToken(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('')
}

function useNativeAutofill(owner: string, pageId: string | undefined, url: string | undefined): void {
  const urlRef = useRef(url)
  urlRef.current = url
  let originKey = ''
  try { originKey = url === undefined ? '' : new URL(url).origin } catch { originKey = '' }
  useEffect(() => {
    if (pageId === undefined) return undefined
    const views = nativeViews()
    if (views === undefined) return undefined
    let stopped = false
    let armed = false
    let polling = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let armedAt = 0
    let failures = 0
    const token = randomToken()
    const source = autofillInpageScript({ transport: 'binding', token, capture: 'partial' })
    let contextId: number | undefined
    const deliver = (message: Record<string, unknown>): void => {
      if (contextId === undefined) return
      const expression = `window.__dshAutofillDeliver && window.__dshAutofillDeliver(${JSON.stringify(JSON.stringify(message))})`
      void views.command(pageId, 'Runtime.evaluate', { expression, returnByValue: true, contextId }).catch(() => {})
    }
    const arm = async (): Promise<void> => {
      await views.command(pageId, 'DshBrowser.armAutofill', { source, token, maxWaitMs: 600_000 })
      if (stopped) {
        void views.command(pageId, 'DshBrowser.disarmAutofill', {}).catch(() => {})
        return
      }
      armed = true
      armedAt = Date.now()
    }
    const tick = async (): Promise<void> => {
      if (stopped || polling) return
      polling = true
      try {
        if (!armed || Date.now() - armedAt > 300_000) await arm()
        const answer = await views.command(pageId, 'DshBrowser.pollAutofill', {}) as { events?: unknown }
        if (!stopped && Array.isArray(answer.events)) {
          for (const event of answer.events) {
            if (typeof event !== 'object' || event === null || Array.isArray(event)) continue
            const autofillEvent = event as Record<string, unknown>
            if (Number.isSafeInteger(autofillEvent.contextId)) contextId = Number(autofillEvent.contextId)
            await handleAutofillMessage({ owner, pageId, url: urlRef.current, token, deliver }, autofillEvent).catch(() => {})
          }
        }
        failures = 0
        if (!stopped) timer = setTimeout(() => { void tick() }, 500)
      } catch {
        // The native view can reject commands for a few hundred milliseconds around a
        // navigation commit. Keep the pump alive with bounded backoff; stopping here strands
        // every binding event that the still-installed isolated world continues to emit.
        failures += 1
        if (!stopped) timer = setTimeout(() => { void tick() }, Math.min(5_000, 500 * (failures + 1)))
      } finally {
        polling = false
      }
    }
    void tick()
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      if (armed) void views.command(pageId, 'DshBrowser.disarmAutofill', {}).catch(() => {})
    }
  }, [owner, pageId, originKey])
}

const KeyIcon = (): ReactNode => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="5.25" cy="8" r="2.75" stroke="currentColor" strokeWidth="1.5" />
    <path d="M8 8h6M12 8v2.25M14 8v1.75" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)
const StopIcon = (): ReactNode => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
)
const MoreIcon = (): ReactNode => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="3.5" cy="8" r="1.25" fill="currentColor" /><circle cx="8" cy="8" r="1.25" fill="currentColor" /><circle cx="12.5" cy="8" r="1.25" fill="currentColor" />
  </svg>
)

function PasswordFillControl(props: {
  readonly owner: string
  readonly pageId: string | undefined
  readonly nativePageId: string | undefined
  readonly url: string | undefined
  readonly t: BrowserBodyProps['t']
}): ReactNode {
  const { owner, pageId, nativePageId, url, t } = props
  const [matches, setMatches] = useState<readonly CredentialMeta[]>([])
  const [menuOpen, setMenuOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [vaultRevision, setVaultRevision] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return undefined
    const channel = new BroadcastChannel('dsh-browser:credentials-changed')
    const changed = (): void => { setVaultRevision(value => value + 1) }
    channel.addEventListener('message', changed)
    return () => { channel.removeEventListener('message', changed); channel.close() }
  }, [])
  useEffect(() => {
    if (url === undefined || (pageId === undefined && nativePageId === undefined)) { setMatches([]); setMenuOpen(false); return }
    let origin = ''
    try { origin = new URL(url).origin } catch { setMatches([]); setMenuOpen(false); return }
    const lifetime = new AbortController()
    setFailed(false)
    setMenuOpen(false)
    fetch(`${CREDENTIALS_ROUTE}?origin=${encodeURIComponent(origin)}`, { headers: { accept: 'application/json' }, signal: lifetime.signal })
      .then(async response => {
        const data = await response.json().catch(() => ({}))
        if (!response.ok || data.ok !== true || !Array.isArray(data.credentials)) throw new Error('credential lookup failed')
        setMatches(data.credentials)
      })
      .catch(() => { if (!lifetime.signal.aborted) setMatches([]) })
    return () => { lifetime.abort() }
  }, [owner, pageId, nativePageId, url, vaultRevision])
  useEffect(() => {
    if (!menuOpen) return
    const closeOutside = (event: MouseEvent): void => {
      if (event.target instanceof Node && wrapRef.current?.contains(event.target) !== true) setMenuOpen(false)
    }
    document.addEventListener('click', closeOutside)
    return () => { document.removeEventListener('click', closeOutside) }
  }, [menuOpen])
  useEffect(() => {
    if (!menuOpen) return
    const first = menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]')
    first?.focus()
  }, [menuOpen])
  if ((pageId === undefined && nativePageId === undefined) || url === undefined || matches.length === 0) return null

  const fill = async (credentialMeta: CredentialMeta): Promise<void> => {
    if (busy) return
    setMenuOpen(false)
    setBusy(true)
    setFailed(false)
    const lifetime = new AbortController()
    try {
      const origin = new URL(url).origin
      const prepare = await fetch(CREDENTIALS_ROUTE, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'prepare-use' }),
        signal: lifetime.signal,
      })
      const prepared = await prepare.json().catch(() => ({}))
      if (!prepare.ok || prepared.ok !== true || typeof prepared.token !== 'string') throw new Error('credential fill preparation failed')
      const response = await fetch(CREDENTIALS_ROUTE, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-dsh-browser-user-fill': '1' },
        body: JSON.stringify({ action: 'use', id: credentialMeta.id, origin, token: prepared.token }),
        signal: lifetime.signal,
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data.ok !== true) throw new Error('credential read failed')
      const credential = data.credential as { username: string; password: string }
      let result: Record<string, unknown>
      if (pageId !== undefined) {
        result = await autofillIframePage(pageId, owner, url, credential, lifetime.signal)
      } else {
        const views = nativeViews()
        if (views === undefined || nativePageId === undefined) throw new Error('autofill target is unavailable')
        const answer = await views.command(nativePageId, 'Runtime.evaluate', {
          expression: fillLoginScript(credential.username, credential.password, origin), returnByValue: true,
        }) as { result?: { value?: Record<string, unknown> } }
        result = answer.result?.value ?? {}
      }
      credential.password = ''
      if (Number(result.filled ?? 0) < 1) throw new Error('login form not found')
    } catch {
      setFailed(true)
    } finally {
      lifetime.abort()
      setBusy(false)
    }
  }

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') { event.preventDefault(); setMenuOpen(false); triggerRef.current?.focus(); return }
    const items = menuRef.current ? [...menuRef.current.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')] : []
    if (items.length === 0) return
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === 'ArrowDown') { event.preventDefault(); items[(index + 1) % items.length]?.focus() }
    else if (event.key === 'ArrowUp') { event.preventDefault(); items[(index - 1 + items.length) % items.length]?.focus() }
    else if (event.key === 'Home') { event.preventDefault(); items[0]?.focus() }
    else if (event.key === 'End') { event.preventDefault(); items[items.length - 1]?.focus() }
  }

  const multi = matches.length > 1
  return (
    <div className={css.accountWrap} ref={wrapRef}>
      <button ref={triggerRef} type="button" className={[css.tool, failed ? css.toolError : ''].join(' ')}
        aria-label={t('password.fill')} title={failed ? t('password.failed') : t('password.fill')}
        aria-haspopup={multi ? 'menu' : undefined} aria-expanded={multi ? menuOpen : undefined} disabled={busy}
        onClick={() => { if (multi) setMenuOpen(open => !open); else void fill(matches[0]) }}><KeyIcon /></button>
      {multi && menuOpen && (
        <div ref={menuRef} className={css.accountMenu} role="menu" aria-label={t('password.fill')} onKeyDown={handleMenuKeyDown}>
          {matches.map(item => (
            <button key={item.id} type="button" role="menuitem" className={css.accountItem} disabled={busy} onClick={() => { void fill(item) }}>
              <span className={css.accountUser}>{item.username}</span>
              <span className={css.accountOrigin}>{item.origin.replace(/^https?:\/\//u, '')}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function SandboxPolicyIcon({ sandboxed }: { readonly sandboxed: boolean }): ReactNode {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d={SHIELD_OUTLINE_PATH} stroke="currentColor" strokeWidth={ICON_REGULAR_STROKE} strokeLinejoin="round" />
      {sandboxed
        ? <path d="M12.1654 5.7552L8.9447 9.41475C8.73044 9.65816 8.53628 9.8804 8.35774 10.0423C8.1713 10.2114 7.94235 10.3717 7.64016 10.4254C7.48207 10.4535 7.32 10.4552 7.16151 10.4294C6.85843 10.3801 6.62728 10.2223 6.43836 10.0559C6.25752 9.89653 6.06037 9.67732 5.84264 9.43705L4.72925 8.20897L5.63557 7.38707L6.74897 8.61594C6.98603 8.87755 7.12974 9.03533 7.24673 9.13839C7.31033 9.19443 7.34485 9.21476 7.35823 9.22122C7.38068 9.22484 7.40352 9.22515 7.42593 9.22122C7.40522 9.22502 7.42893 9.23294 7.53583 9.136C7.65132 9.03126 7.79316 8.87139 8.02643 8.60638L11.2479 4.94763L12.1654 5.7552Z" fill="currentColor" />
        : <path d="M10.6074 4.40278L8.00975 6.99973L10.6074 9.59739L9.59736 10.6074L6.9997 8.00978L4.40274 10.6074L3.3927 9.59739L5.98966 6.99973L3.3927 4.40278L4.40274 3.39273L6.9997 5.98969L9.59736 3.39273L10.6074 4.40278Z" fill="currentColor" transform="translate(1.2 0.8)" />}
    </svg>
  )
}

/** Browser body props assembled by the tab seat. */
export type BrowserBodyProps = PropsRuntime<'sidebar.right.pane.tab'>
  & PropsStore<BrowserStore>
  & PropsLocale<typeof SIDEBAR_BROWSER_LOCALE_NS>
  & InjectFace<BrowserInjected>

function useBrowserDraft(url: string | undefined, revision: number): readonly [string, (value: string) => void, () => void] {
  const [edit, setEdit] = useState<{ readonly revision: number; readonly value: string }>()
  return [edit?.revision === revision ? edit.value : url ?? '',
    (value) => { setEdit({ revision, value }) },
    () => { setEdit(undefined) }]
}

/** Render provider-neutral navigation state and optional controls. */
export function BrowserBody(props: BrowserBodyProps): ReactNode {
  const {
    mount, loadUrl, submitInput, restore, goBack, goForward, reload, chromeCapabilities, stop, setZoom, findInPage, stopFind, setSandbox, shortcuts, engines,
    bindAddressFocus, dismissShortcut, useBrowserState, useStartPage, useStore, useTabInfo, useContextMenu, t, sessionId,
  } = props
  const { tab } = useTabInfo()
  const { getTriggerProps } = useContextMenu()
  useEffect(() => tab.actions.bindCommands({ refresh: () => { reload(tab.id) } }), [tab.actions, tab.id, reload])
  const addressRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLFormElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const overflowRef = useRef<HTMLDivElement>(null)
  useEffect(() => bindAddressFocus(tab.id, () => {
    const input = addressRef.current
    if (input === null) return
    input.focus()
    input.select()
  }), [bindAddressFocus, tab.id])
  const saved = useStore(state => state.byTab[tab.id])
  const initial = useRef(saved)
  const initialUrl = useRef(tab.navigation.params?.url)
  const initialNavigationRevision = useRef(tab.navigation.revision)
  const lastNavigationRevision = useRef(tab.navigation.revision)
  const [initFailure, setInitFailure] = useState<BrowserInitFailure>()
  // Capability fallback: a caller without the receipt API still gets the old
  // initial-URL path, but never a crash when it returns nothing.
  const runNavigate = (tabId: typeof tab.id, request: { url: string; navigationRevision: number }) => {
    const runner = (props as { navigate?: typeof props.navigate }).navigate
    if (runner !== undefined) return runner(tabId, request)
    const outcome = loadUrl(tabId, request.url)
    return outcome ?? { ok: true as const, requestId: '' }
  }
  const viewportId = useId()
  const [mountEpoch, setMountEpoch] = useState(0)
  const [focused, setFocused] = useState(false)
  const [enginesOpen, setEnginesOpen] = useState(false)
  const [engineFailure, setEngineFailure] = useState<StartPageFailure>()
  const state = useBrowserState(tab.id)
  const takeoverCurrent = useRef<{ url: string; active: boolean; navigationUrl?: string }>({ url: '', active: false })
  const [takeover, setTakeover] = useState<{ notice?: TakeoverNotice; error?: boolean }>({})
  const takeoverChannel = useRef<ReturnType<typeof connectBrowserTakeover>>()
  const webPage = useSyncExternalStore(subscribeIframePages, () => iframePage(sessionId, viewportId))
  const lastVerifiedWebPage = useRef<{ sessionId: string; epoch: number; page: NonNullable<typeof webPage> }>()
  if (webPage) lastVerifiedWebPage.current = { sessionId, epoch: mountEpoch, page: webPage }
  const takeoverWebPage = webPage ?? (lastVerifiedWebPage.current?.sessionId === sessionId
    && lastVerifiedWebPage.current.epoch === mountEpoch && state?.initialization?.stage !== 'failed' ? lastVerifiedWebPage.current.page : undefined)
  const observedPage = props.currentPage?.(tab.id)
  const carrierPageId = observedPage?.guestId ?? state?.initialization?.guestId
  const pageId = takeoverWebPage?.pageId ?? (carrierPageId?.startsWith('iframe:') ? undefined : carrierPageId)
  takeoverCurrent.current = { url: takeoverWebPage?.url ?? observedPage?.url ?? state?.frame.target?.url ?? '',
    active: tab.visible === true && (takeoverWebPage === undefined || webPage !== undefined),
    ...takeoverWebPage?.navigationUrl === undefined ? {} : { navigationUrl: takeoverWebPage.navigationUrl } }
  useEffect(() => {
    if (!pageId) return
    const lifetime = new AbortController()
    takeoverChannel.current = connectBrowserTakeover({ owner: sessionId, tabId: tab.id, pageId,
      current: () => takeoverCurrent.current,
      changed: (notice, error) => { setTakeover(previous => nextTakeoverState(previous, notice, error)) },
    }, lifetime.signal)
    return () => { lifetime.abort(); takeoverChannel.current = undefined }
  }, [sessionId, tab.id, pageId])
  const startPage = useStartPage(value => value)
  const frame = state?.frame ?? EMPTY_FRAME
  const chrome = chromeCapabilities(tab.id)
  const restoreTarget = state === undefined ? currentBrowserTarget(initial.current) : state.restoreTarget
  const target = frame.target ?? restoreTarget
  const [draft, setDraft, resetDraft] = useBrowserDraft(target?.url ?? initialUrl.current, state?.commandRevision ?? 0)

  // A trusted navigation aimed at this tab (from the plugin bridge or another
  // sidebar action) changes the revision without remounting the body. Hand the
  // exact (tab, revision) to the controller; a missing controller is rebuilt
  // from the last committed mount instead of being silently ignored.
  useEffect(() => {
    if (tab.navigation.revision === lastNavigationRevision.current) return
    lastNavigationRevision.current = tab.navigation.revision
    const url = tab.navigation.params?.url
    if (url === undefined || url === '') return
    const outcome = runNavigate(tab.id, { url, navigationRevision: tab.navigation.revision })
    setInitFailure(outcome.ok ? undefined : outcome.reason)
  }, [tab.navigation.revision, tab.navigation.params, tab.id, runNavigate])

  useLayoutEffect(() => {
    const hide = mount({
      tabId: tab.id, sessionId, navigationRevision: initialNavigationRevision.current,
      signal: tab.signal, viewportId, applicationOrigin: window.location.origin,
      initial: initial.current, initialUrl: initialUrl.current,
      openTab: (url) => { tab.actions.openTab('browser', { params: { url }, revealIfOpened: false }) },
    })
    setMountEpoch(value => value + 1)
    return hide
  }, [mount, tab.id, tab.signal, tab.actions, viewportId, props.actions, sessionId])

  const unknown = frame.address === 'unknown'
  const externalUrl = unknown ? undefined : target?.url
  const sandboxed = frame.sandboxEnabled
  const addressShortcut = tab.shortcuts?.find(row => row.id === 'browser.address')
  const failure = state?.addressFailure
  const error = frame.error
  const pageUrl = target?.url ?? ''
  const preview = draft.trim() === '' || draft.trim() === pageUrl
    ? undefined
    : resolveOmniboxInput(draft, {
      defaultSearchEngineId: startPage.defaultSearchEngineId,
      searchEngines: searchEnginePreferences(startPage),
      applicationOrigin: window.location.origin,
    })
  const previewSearchEngineId = preview?.kind === 'resolved' && preview.primary.kind === 'search'
    ? preview.primary.engineId
    : undefined
  const previewEngine = previewSearchEngineId === undefined
    ? undefined
    : startPage.engines.find(engine => engine.id === previewSearchEngineId)
  const alternativeSearch = preview?.kind === 'resolved' && preview.alternative?.kind === 'search'
    ? preview.alternative
    : undefined
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const outcome = submitInput(tab.id, draft)
    if (outcome !== undefined) setInitFailure(outcome.ok ? undefined : outcome.reason)
  }
  const openShortcutUrl = (url: string, mode: 'current' | 'new-tab'): void => {
    if (mode === 'new-tab') tab.actions.openTab('browser', { params: { url }, revealIfOpened: false })
    else {
      const outcome = loadUrl(tab.id, url)
      if (outcome !== undefined) setInitFailure(outcome.ok ? undefined : outcome.reason)
    }
  }
  // A rejected address already has its precise `error.*` notice; showing the
  // generic lifecycle failure next to it would duplicate the same event.
  const reportedInitFailure = initFailure
    ?? (state?.initialization?.stage === 'failed' ? state.initialization.reason : undefined)
  // `addressFailure` and `frame.error` already render these two precisely.
  const activeInitFailure = reportedInitFailure === 'navigation-rejected' || reportedInitFailure === 'navigation-failed'
    ? undefined
    : reportedInitFailure

  const displayUrl = takeoverWebPage?.url ?? observedPage?.url ?? pageUrl
  const activeSourcePageId = takeoverWebPage?.pageId ?? pageId
  const [toolbarNarrow, setToolbarNarrow] = useState(false)
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current
    if (toolbar === null || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width ?? toolbar.clientWidth
      setToolbarNarrow(width < 440)
    })
    observer.observe(toolbar)
    return () => { observer.disconnect() }
  }, [])

  const [displayPreference, setDisplayPreference] = useState(() => originDisplayPreference(displayUrl))
  const displayConfigurable = originOf(displayUrl) !== undefined
  // Host-held preferences can arrive after the first render; watch applies them for this origin.
  useEffect(() => watchDisplayPreferences(displayUrl, preference => {
    setDisplayPreference(preference)
    setZoom(tab.id, preference.zoom)
  }), [displayUrl, tab.id, setZoom])
  const applyDisplayPreference = (patch: { zoom?: number; mobileUa?: boolean }): { zoom: number; mobileUa: boolean } => {
    const next = writeOriginDisplayPreference(displayUrl, patch)
    setDisplayPreference(next)
    setZoom(tab.id, next.zoom)
    return next
  }
  const changeZoom = (direction: 1 | -1 | 0): void => {
    const next = direction === 0 ? writeOriginDisplayPreference(displayUrl, { zoom: 1 }) : zoomBy(displayUrl, direction)
    setDisplayPreference(next)
    setZoom(tab.id, next.zoom)
  }

  const [overflowOpen, setOverflowOpen] = useState(false)
  useEffect(() => {
    if (!overflowOpen) return
    const close = (event: MouseEvent): void => {
      if (event.target instanceof Node && overflowRef.current?.contains(event.target) !== true) setOverflowOpen(false)
    }
    document.addEventListener('click', close)
    return () => { document.removeEventListener('click', close) }
  }, [overflowOpen])

  const [popup, setPopup] = useState<{ url: string; id: number } | undefined>()
  useEffect(() => {
    const listener = (event: Event): void => {
      const detail = (event as CustomEvent<BrowserPopupEventDetail>).detail
      if (detail?.tabId !== tab.id || typeof detail.url !== 'string') return
      setPopup(current => ({ url: detail.url, id: (current?.id ?? 0) + 1 }))
    }
    window.addEventListener(BROWSER_POPUP_EVENT, listener)
    return () => { window.removeEventListener(BROWSER_POPUP_EVENT, listener) }
  }, [tab.id])

  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findCount, setFindCount] = useState({ matches: 0, active: 0 })
  const findRequestRef = useRef(0)
  const closeFind = (): void => {
    findRequestRef.current++
    setFindOpen(false)
    setFindCount({ matches: 0, active: 0 })
    stopFind(tab.id)
  }
  const runFind = (direction: 'forward' | 'backward', restart = false): void => {
    if (findQuery === '') {
      setFindCount({ matches: 0, active: 0 })
      stopFind(tab.id)
      return
    }
    const request = ++findRequestRef.current
    void findInPage(tab.id, findQuery, direction, restart).then(result => {
      if (request === findRequestRef.current) setFindCount(result)
    })
  }
  useEffect(() => {
    if (!findOpen || findQuery === '') return
    const timer = window.setTimeout(() => { runFind('forward', true) }, 150)
    return () => { window.clearTimeout(timer) }
  }, [findOpen, findQuery, tab.id, displayUrl])
  useEffect(() => {
    if (findOpen) findInputRef.current?.focus()
  }, [findOpen])
  useEffect(() => {
    findRequestRef.current++
    setFindOpen(false)
    setFindQuery('')
    setFindCount({ matches: 0, active: 0 })
    stopFind(tab.id)
  }, [tab.id, pageUrl, stopFind])

  const handleChromeShortcut = (shortcut: BrowserShortcutEventDetail['shortcut']): void => {
    if (shortcut === 'find') {
      if (!chrome.find) return
      setFindOpen(true)
      requestAnimationFrame(() => {
        findInputRef.current?.focus()
        findInputRef.current?.select()
      })
    } else if (chrome.zoom && displayConfigurable) {
      if (shortcut === 'zoom-in') changeZoom(1)
      else if (shortcut === 'zoom-out') changeZoom(-1)
      else changeZoom(0)
    }
  }
  useEffect(() => {
    const custom = (event: Event): void => {
      const detail = (event as CustomEvent<BrowserShortcutEventDetail>).detail
      if (detail === undefined) return
      if (detail.tabId !== tab.id && detail.sourcePageId !== activeSourcePageId) return
      handleChromeShortcut(detail.shortcut)
    }
    const keydown = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const active = document.activeElement
      if (active === null || rootRef.current?.contains(active) !== true) return
      const key = event.key.toLowerCase()
      const shortcut = key === 'f' ? 'find' as const
        : key === '+' || key === '=' ? 'zoom-in' as const
          : key === '-' || key === '_' ? 'zoom-out' as const
            : key === '0' ? 'zoom-reset' as const : undefined
      if (shortcut === undefined) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      handleChromeShortcut(shortcut)
    }
    window.addEventListener(BROWSER_SHORTCUT_EVENT, custom)
    window.addEventListener('keydown', keydown, true)
    return () => {
      window.removeEventListener(BROWSER_SHORTCUT_EVENT, custom)
      window.removeEventListener('keydown', keydown, true)
    }
  })

  useNativeCredentialCapture(sessionId, takeoverWebPage === undefined ? pageId : undefined)
  useNativeAutofill(sessionId, takeoverWebPage === undefined ? pageId : undefined, takeoverWebPage?.url ?? observedPage?.url)
  useWebviewAutofill(sessionId, takeoverWebPage === undefined ? pageId : undefined, takeoverWebPage?.url ?? observedPage?.url)

  const searchEngineControl = <SearchEngineMenu data={startPage} t={t} actions={engines} onManage={() => { setEnginesOpen(true) }}
    onFailure={setEngineFailure} />
  const externalControl = <button type="button" className={css.tool} aria-label={t('external')} title={t('external')} disabled={externalUrl === undefined}
    onClick={externalUrl === undefined ? undefined : () => { window.open(externalUrl, '_blank', 'noopener,noreferrer') }}
  ><IconRightUpOutlineRegular size={14} /></button>
  const sandboxTitle = t(sandboxed === true ? 'sandbox.disable' : 'sandbox.enable') + ' — ' + t('manual.automationUnavailable')
  const overflowHasContent = (chrome.zoom || chrome.mobileLayout) && displayConfigurable || toolbarNarrow
  const sandboxControl = sandboxed === undefined ? undefined : <button
    type="button"
    className={[css.tool, sandboxed ? '' : css.sandboxOff].join(' ')}
    aria-label={t(sandboxed ? 'sandbox.disable' : 'sandbox.enable')}
    title={sandboxTitle}
    aria-pressed={!sandboxed}
    onClick={() => { setSandbox(tab.id, !sandboxed) }}
  ><SandboxPolicyIcon sandboxed={sandboxed} /></button>

  return (
    <div className={css.root} ref={rootRef}>
      <div
        style={{ display: 'contents' }}
        onBlur={(event) => {
          // Keep the hint — and its "search this" button — mounted while Tab
          // moves focus between the address bar and the hint container. Only
          // clear once focus leaves this whole toolbar/hint container.
          const next = event.relatedTarget as Node | null
          if (next !== null && event.currentTarget.contains(next)) return
          setFocused(false)
        }}
      >
      <TakeoverBanner notice={takeover.notice} error={takeover.error}
        label={t('takeover.waiting', { reason: takeover.notice?.reason ?? '' })}
        done={t('takeover.done')} skip={t('takeover.skip')} failure={t('takeover.failed')}
        answer={outcome => { void takeoverChannel.current?.answer(outcome) }} />
      <form className={css.toolbar} ref={toolbarRef} onSubmit={submit}>
        <button type="button" className={css.tool} aria-label={t('back')} title={t('back')} disabled={!frame.canGoBack} onClick={() => { goBack(tab.id) }}><IconChevronLeftOutlineRegular /></button>
        <button type="button" className={css.tool} aria-label={t('forward')} title={t('forward')} disabled={!frame.canGoForward} onClick={() => { goForward(tab.id) }}><IconChevronRightOutlineRegular /></button>
        <Tooltip label={t(frame.loading && chrome.stop ? 'stop' : 'reload')} shortcutKeys={tab.refreshShortcut?.keys} side="bottom" delayMs={500}>
          <button type="button" className={css.tool} aria-label={t(frame.loading && chrome.stop ? 'stop' : 'reload')} aria-keyshortcuts={tab.refreshShortcut?.aria} disabled={target === undefined || mountEpoch === 0}
            onClick={() => { if (frame.loading && chrome.stop) stop(tab.id); else reload(tab.id) }}>{frame.loading && chrome.stop ? <StopIcon /> : <IconRefreshOutlineRegular />}</button>
        </Tooltip>
        {!toolbarNarrow && searchEngineControl}
        <div className={css.addressBox}>
          <input
            ref={addressRef}
            className={[css.address, unknown ? css.addressUnknown : ''].join(' ')}
            value={draft}
            aria-label={t('address.placeholder')}
            aria-keyshortcuts={addressShortcut?.aria}
            title={addressShortcut === undefined ? undefined : t('address.shortcut', { keys: addressShortcut.keys.join(' ') })}
            placeholder={t('address.placeholder')}
            spellCheck={false}
            onChange={(event) => { setDraft(event.currentTarget.value) }}
            onFocus={() => { setFocused(true) }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                resetDraft()
                event.currentTarget.blur()
                return
              }
              // oxlint-disable-next-line typescript/no-deprecated -- IME 229 covers engines without isComposing.
              if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault()
            }}
          />
          {unknown && <span className={css.addressChanged}>{t('address.changed')}</span>}
          <button type="submit" className={[css.tool, css.addressGo].join(' ')} aria-label={t('go')} title={t('go')}><IconLinkOutlineRegular /></button>
        </div>
        <PasswordFillControl owner={sessionId} pageId={takeoverWebPage?.pageId} nativePageId={takeoverWebPage === undefined ? pageId : undefined} url={takeoverWebPage?.url ?? observedPage?.url ?? pageUrl} t={t} />
        {!toolbarNarrow && externalControl}
        {!toolbarNarrow && sandboxControl}
        {overflowHasContent && <div className={css.overflowWrap} ref={overflowRef}>
          <button type="button" className={css.tool} aria-label={t('menu.more')} title={t('menu.more')} aria-expanded={overflowOpen}
            onClick={() => { setOverflowOpen(open => !open) }}><MoreIcon /></button>
          {overflowOpen && <div className={css.overflowMenu} role="menu">
            {chrome.zoom && displayConfigurable && <div className={css.zoomRow}>
              <span>{t('zoom.label')}</span>
              <button type="button" onClick={() => { changeZoom(-1) }} aria-label={t('zoom.out')}>−</button>
              <span className={css.zoomValue}>{Math.round(displayPreference.zoom * 100)}%</span>
              <button type="button" onClick={() => { changeZoom(1) }} aria-label={t('zoom.in')}>+</button>
              <button type="button" onClick={() => { changeZoom(0) }}>{t('zoom.reset')}</button>
            </div>}
            {chrome.mobileLayout && displayConfigurable && <button type="button" className={css.menuAction} aria-pressed={displayPreference.mobileUa}
              onClick={() => { applyDisplayPreference({ mobileUa: !displayPreference.mobileUa }); reload(tab.id) }}>
              {t(displayPreference.mobileUa ? 'layout.mobileOn' : 'layout.mobileOff')}
            </button>}
            {toolbarNarrow && <div className={css.menuTools}>{searchEngineControl}{externalControl}{sandboxControl}</div>}
          </div>}
        </div>}
      </form>
      <CredentialSavePrompt owner={sessionId} pageId={pageId} t={t} />
      <OtpauthSetupBanner owner={sessionId} pageId={pageId} t={t} />
      {focused && preview?.kind === 'resolved' && (
        <div className={css.addressHint} role="status">
          <span className={css.addressHintText}>
            {preview.primary.kind === 'search'
              ? t('address.searchHint', { engine: previewEngine?.label ?? preview.primary.engineId, query: preview.primary.query })
              : t('address.openHint', { url: preview.primary.target.url })}
          </span>
          {alternativeSearch !== undefined && (
            <button type="button" className={css.addressHintAction}
              onMouseDown={(event) => { event.preventDefault() }}
              onClick={() => { loadUrl(tab.id, alternativeSearch.target.url) }}>
              {t('address.searchThis')}
            </button>
          )}
        </div>
      )}
      {focused && preview?.kind === 'refused' && preview.reason !== 'empty' && (
        <div className={css.addressHint} role="alert">
          <span className={css.addressHintError}>{t(`error.${preview.reason}`)}</span>
        </div>
      )}
      </div>
      {popup !== undefined && <div key={popup.id} className={css.popupBanner} role="status">
        <span className={css.popupText}>{t('popup.message', { url: popup.url })}</span>
        <span className={css.popupActions}>
          <button type="button" onClick={() => {
            tab.actions.openTab('browser', { params: { url: popup.url }, revealIfOpened: false })
            setPopup(undefined)
          }}>{t('popup.openHere')}</button>
          <button type="button" onClick={() => { window.open(popup.url, '_blank', 'noopener,noreferrer'); setPopup(undefined) }}>{t('popup.openExternal')}</button>
          <button type="button" aria-label={t('popup.dismiss')} onClick={() => { setPopup(undefined) }}><StopIcon /></button>
        </span>
      </div>}
      {sandboxed === false && <div className={css.sandboxWarning} role="status">{t('sandbox.warning')}</div>}
      {error !== undefined && <div className={css.failure} role="status">{error.code !== undefined && error.description !== undefined
        ? t('load.failed.detail', { code: String(error.code), description: error.description })
        : t('load.failed')}</div>}
      {failure !== undefined && <div className={css.failure} role="alert">{t(`error.${failure}`)}</div>}
      {activeInitFailure !== undefined && (
        <div className={css.failure} role="alert" data-init-failure={activeInitFailure}>
          {t(`init.failed.${activeInitFailure}`)}
        </div>
      )}
      {engineFailure !== undefined && <div className={css.failure} role="alert">{t(`error.${engineFailure}`)}</div>}
      <div className={css.content} aria-busy={frame.loading}>
        {frame.loading && <div className={css.loadProgress} aria-hidden="true" />}
        {findOpen && chrome.find && <div className={css.findBar} role="search">
          <input ref={findInputRef} value={findQuery} aria-label={t('find.placeholder')} placeholder={t('find.placeholder')}
            onChange={event => { findRequestRef.current++; setFindQuery(event.currentTarget.value) }}
            onKeyDown={event => {
              if (event.key === 'Escape') { event.preventDefault(); closeFind() }
              else if (event.key === 'Enter') { event.preventDefault(); runFind(event.shiftKey ? 'backward' : 'forward') }
            }} />
          <span className={css.findCount}>{t('find.count', { active: findCount.active, matches: findCount.matches })}</span>
          <button type="button" aria-label={t('find.previous')} title={t('find.previous')} disabled={findQuery === ''} onClick={() => { runFind('backward') }}>↑</button>
          <button type="button" aria-label={t('find.next')} title={t('find.next')} disabled={findQuery === ''} onClick={() => { runFind('forward') }}>↓</button>
          <button type="button" aria-label={t('find.close')} title={t('find.close')} onClick={closeFind}><StopIcon /></button>
        </div>}
        <div id={viewportId} className={css.viewport} aria-label={t('type.label')} />
        {restoreTarget !== undefined && <section className={css.restore} aria-label={t('restore.previous')}>
          <p className={css.restoreLabel}>{t('restore.previous')}</p>
          <p className={css.restoreTitle}>{restoreTarget.title}</p>
          <p className={css.restoreUrl}>{restoreTarget.url}</p>
          <Button variant="primary" size="sm" disabled={mountEpoch === 0} onClick={() => { restore(tab.id) }}>
            {t('restore.action')}
          </Button>
        </section>}
        {restoreTarget === undefined && target === undefined && !frame.loading && error === undefined && (
          startPage.status === 'ready'
            ? <StartPage data={startPage} t={t} actions={shortcuts} open={openShortcutUrl}
              sessionId={sessionId} tabId={tab.id} getTriggerProps={getTriggerProps} />
            : <div className={css.placeholder}>
              <div className={css.start}>{t(startPage.status === 'loading' ? 'startpage.loading' : 'start')}</div>
            </div>
        )}
      </div>
      {unknown && <p className={css.limit}>{t('address.unknown')}</p>}
      <EngineSettingsDialog open={enginesOpen} data={startPage} t={t} actions={engines}
        onClose={() => { setEnginesOpen(false) }} />
      <ShortcutDialog open={state?.shortcutDraft !== undefined} shortcut={undefined} seed={state?.shortcutDraft}
        t={t} actions={shortcuts} onClose={() => { dismissShortcut(tab.id) }} />
    </div>
  )
}
