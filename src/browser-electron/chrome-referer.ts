/** Reject requests originating from the proxied guest document. */
import type { IncomingMessage } from 'node:http'
import { GUEST_ROUTE } from '../../assets/browser-policy.mjs'

export function chromeReferer(request: IncomingMessage): boolean {
  const referer = String(request.headers.referer ?? '')
  if (referer !== '') {
    try {
      return !new URL(referer).pathname.startsWith(GUEST_ROUTE)
    } catch {
      return false
    }
  }
  // A no-referrer same-origin fetch is not desktop evidence: the proxied guest can strip
  // Referer explicitly, while the browser chrome's own same-origin fetches carry one by default.
  if (String(request.headers['sec-fetch-site'] ?? '').toLowerCase() === 'same-origin') return false
  const origin = String(request.headers.origin ?? '').trim().toLowerCase()
  return origin === '' || origin.startsWith('dsh-app:') || origin.startsWith('dsh-desktop:')
}
