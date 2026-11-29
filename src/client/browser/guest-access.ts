/** Keep the host-minted opaque guest capability tied to the live app document. */
import type { Context } from '@deepseek-ai/cordis'
import { GUEST_ACCESS_GLOBAL, GUEST_ACCESS_ROUTE, GUEST_ACCESS_REVOKE_ROUTE } from '../../../assets/browser-policy.mjs'

const RENEW_INTERVAL_MS = 60_000

function guestAccess(): { token?: unknown; expiresAt?: unknown; revocation?: unknown } | undefined {
  const access = (globalThis as Record<string, unknown>)[GUEST_ACCESS_GLOBAL]
  return access !== null && typeof access === 'object' && !Array.isArray(access)
    ? access as { token?: unknown; expiresAt?: unknown }
    : undefined
}

function guestAccessRevocation(): string {
  const revocation = guestAccess()?.revocation
  return typeof revocation === 'string' ? revocation : ''
}

function guestAccessToken(): string {
  const token = guestAccess()?.token
  return typeof token === 'string' ? token : ''
}

function writeGuestAccess(token: string, expiresAt: unknown, revocation: unknown): void {
  const previous = guestAccessToken()
  ;(globalThis as Record<string, unknown>)[GUEST_ACCESS_GLOBAL] = {
    ...guestAccess(),
    token,
    ...typeof expiresAt === 'number' ? { expiresAt } : {},
    ...typeof revocation === 'string' && revocation !== '' ? { revocation } : {},
  }
  if (token === previous || typeof document === 'undefined') return
  for (const frame of document.querySelectorAll('iframe[data-sidebar-browser-frame="iframe"]')) {
    try { frame.contentWindow?.postMessage({ type: 'dsh.browser.guest.access', token }, '*') } catch { /* A frame that is already unloading does not need the rotation. */ }
  }
}

async function renewGuestAccess(): Promise<void> {
  const token = guestAccessToken()
  if (token === '') return
  const response = await fetch(GUEST_ACCESS_ROUTE, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ token, revocation: guestAccessRevocation() }),
  })
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) revokeGuestAccess(false)
    return
  }
  const body = await response.json() as { token?: unknown; expiresAt?: unknown }
  if (typeof body.token === 'string' && body.token !== '') writeGuestAccess(body.token, body.expiresAt, body.revocation)
}

function revokeGuestAccess(persisted: boolean): void {
  if (persisted) return
  const token = guestAccessToken()
  if (token === '') return
  void fetch(GUEST_ACCESS_REVOKE_ROUTE, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    keepalive: true,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ token, revocation: guestAccessRevocation() }),
  }).catch(() => {})
}

/**
 * Renew the opaque-guest bearer capability only while this trusted document remains authenticated.
 * Guest traffic never extends the capability, so closing the document or losing the host session
 * leaves it to expire; an explicit pagehide revocation handles the common close path immediately.
 * @param ctx - plugin client context whose disposal stops the watcher.
 */
export function watchGuestAccess(ctx: Context): void {
  if (typeof window === 'undefined' || typeof fetch !== 'function' || guestAccessToken() === '') return
  let active = true
  let inFlight = false
  const renew = (): void => {
    if (!active || inFlight) return
    inFlight = true
    void renewGuestAccess().catch(() => {}).finally(() => { inFlight = false })
  }
  const onVisible = (): void => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') renew()
  }
  const onPageHide = (event: PageTransitionEvent): void => { revokeGuestAccess(event.persisted) }
  renew()
  const timer = setInterval(renew, RENEW_INTERVAL_MS)
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', onVisible)
  window.addEventListener('pagehide', onPageHide)
  ctx.effect(() => () => {
    active = false
    clearInterval(timer)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('focus', onVisible)
    window.removeEventListener('pagehide', onPageHide)
  }, 'dsh-builtin-browser: guest access lifecycle')
}
