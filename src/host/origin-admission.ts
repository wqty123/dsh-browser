/**
 * Browser-origin checks used after DSH authenticates each plugin HTTP request.
 * Desktop protocol forwarding supplies the host session cookie while Chromium may omit Origin
 * and Referer for the custom application scheme. These checks preserve that request shape and
 * reject browser requests that explicitly name another web origin.
 * @module dsh-browser/host/origin-admission
 */
import type { IncomingMessage } from 'node:http'

/** The shell's own URL schemes. Only the shell can mint a document on one of these. */
const APP_SCHEMES = ['dsh-app:', 'dsh-desktop:']

/** electron-rs/Tauri shell document hosts; browser guests are explicitly barred from them. */
const APP_HOSTNAMES = new Set(['ipc.localhost', 'tauri.localhost'])

/**
 * Whether a URL value identifies the trusted shell document rather than an ordinary web origin.
 * The Tauri carrier uses loopback pseudo-hosts instead of Electron's custom application scheme.
 */
export function trustedShellOrigin(value: string): boolean {
  if (APP_SCHEMES.includes(schemeOf(value) ?? '')) return true
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' && APP_HOSTNAMES.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * The scheme of a header value, when it names a URL.
 * @param value - a raw header value.
 * @returns the scheme, or undefined when the value is absent, opaque or unparseable.
 */
function schemeOf(value: string): string | undefined {
  if (value === '' || value === 'null') return undefined
  try {
    return new URL(value).protocol
  } catch {
    return undefined
  }
}

/**
 * Whether a request may touch the settings document.
 * @param request - the incoming request.
 * @param writing - true for PUT/POST, which is held to the stricter rule.
 * @returns whether the request is admitted.
 */
export function sameOrigin(request: IncomingMessage, writing = false): boolean {
  const origin = String(request.headers.origin ?? '').trim()
  const site = String(request.headers['sec-fetch-site'] ?? '').toLowerCase()

  // A shell URL, in either the Origin or the referrer: the strongest evidence there is.
  if (trustedShellOrigin(origin)) return true
  if (trustedShellOrigin(String(request.headers.referer ?? ''))) return true

  // Desktop custom-scheme requests can omit browser origin metadata. The route's host-cookie
  // gate has already authenticated them; the renderer headers retain compatibility with older
  // shells that omit Origin while forwarding settings writes.
  if (origin === '') {
    // Fetch metadata is explicit negative evidence even when a read omits Origin. The shell-scheme
    // exception above remains first because cross-scheme desktop panel requests are marked cross-site.
    if (site === 'cross-site' || site === 'same-site') return false
    const agent = String(request.headers['user-agent'] ?? '')
    const language = String(request.headers['accept-language'] ?? '')
    if (/^Mozilla\/5\.0/.test(agent) && language !== '') return true
    // A missing Origin is valid for reads after the host-cookie gate has admitted the caller.
    return !writing
  }

  // `cross-site` is another origin entirely; `same-site` is another origin of the same site
  // (a.example.com -> b.example.com), which is not this panel either. Both are refused.
  if (site === 'cross-site' || site === 'same-site') return false
  // `Origin: null` is a sandboxed or opaque-origin document. Never this panel.
  if (origin === 'null') return false
  try {
    const parsed = new URL(origin)
    // The host comparison is for http(s), where a page and its route share one host.
    return parsed.host.toLowerCase() === String(request.headers.host ?? '').trim().toLowerCase()
  } catch {
    return false
  }
}
