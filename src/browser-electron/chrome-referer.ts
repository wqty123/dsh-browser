/** Reject requests originating from the proxied guest document. */
import type { IncomingMessage } from 'node:http'
import { GUEST_ROUTE } from '../../assets/browser-policy.mjs'
import { trustedShellOrigin } from '../host/origin-admission.ts'

export function chromeReferer(request: IncomingMessage): boolean {
  const referer = String(request.headers.referer ?? '')
  if (referer !== '') {
    try {
      return !new URL(referer).pathname.startsWith(GUEST_ROUTE)
    } catch {
      return false
    }
  }
  const origin = String(request.headers.origin ?? '').trim()
  // A shell document remains positive evidence even when its fetch metadata calls the forwarded
  // loopback route same-origin. Browser guests cannot mint dsh-app/dsh-desktop or the electron-rs
  // pseudo-host origins, so this does not reopen the no-referrer proxied-guest path below.
  if (trustedShellOrigin(origin)) return true
  // A no-referrer same-origin fetch is not desktop evidence: the proxied guest can strip
  // Referer explicitly, while the browser chrome's own same-origin fetches carry one by default.
  if (String(request.headers['sec-fetch-site'] ?? '').toLowerCase() === 'same-origin') return false
  return origin === ''
}
