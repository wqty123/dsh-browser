/**
 * Pure policy for the built-in Electron host's stability recovery.
 *
 * This module deliberately has no Electron import: the routing decisions and
 * the recovery page markup are small enough to pin directly in unit tests,
 * while `host-stability-runtime.ts` owns the event wiring.
 */

export interface PopupOpenDetails {
  readonly url: string
  readonly features?: string
  readonly frameName?: string
  readonly disposition?: string
}

export type PopupRoute =
  | { readonly kind: 'tab' }
  | { readonly kind: 'popup'; readonly width: number; readonly height: number }
  | { readonly kind: 'external' }
  | { readonly kind: 'deny' }

export type ExternalProtocolKind = 'internal' | 'blocked' | 'external' | 'invalid'

export const STABILITY_DATA_URL_PREFIX = 'data:text/html;charset=utf-8,'
export const STABILITY_RETRY_HASH = '#dsh-stability-retry'
export const STABILITY_PROCEED_HASH = '#dsh-stability-proceed'

const BLOCKED_SCHEMES = new Set(['javascript:', 'file:', 'vbscript:'])
const INTERNAL_SCHEMES = new Set(['http:', 'https:', 'about:', 'blob:', 'data:', 'chrome:', 'devtools:', 'view-source:'])

function parsedUrl(url: string): URL | undefined {
  try { return new URL(url) } catch { return undefined }
}

/** Classify a non-HTTP(S) URL before it can disappear into the operating system. */
export function externalProtocolKind(url: string): ExternalProtocolKind {
  const parsed = parsedUrl(url)
  if (parsed === undefined) return 'invalid'
  const protocol = parsed.protocol.toLowerCase()
  if (INTERNAL_SCHEMES.has(protocol)) return 'internal'
  if (BLOCKED_SCHEMES.has(protocol)) return 'blocked'
  return /^[a-z][a-z0-9+.-]*:$/u.test(protocol) ? 'external' : 'invalid'
}

/** The scheme used for one external-protocol prompt decision, without the trailing colon. */
export function externalProtocolScheme(url: string): string | undefined {
  const parsed = parsedUrl(url)
  if (parsed === undefined) return undefined
  return parsed.protocol.replace(/:$/u, '').toLowerCase()
}

export interface PopupFeatures {
  readonly width?: number
  readonly height?: number
  readonly explicitPopup: boolean
}

/** Parse Chromium's `window.open` feature string for the sizing fields Electron forwards. */
export function parsePopupFeatures(features: string | undefined): PopupFeatures {
  let width: number | undefined
  let height: number | undefined
  let explicitPopup = false
  for (const part of (features ?? '').split(',')) {
    const separator = part.indexOf('=')
    const key = (separator === -1 ? part : part.slice(0, separator)).trim().toLowerCase()
    const raw = separator === -1 ? '' : part.slice(separator + 1).trim()
    const value = Number.parseInt(raw, 10)
    if (key === 'width' && Number.isFinite(value) && value > 0) {
      width = value
      explicitPopup = true
    } else if (key === 'height' && Number.isFinite(value) && value > 0) {
      height = value
      explicitPopup = true
    } else if (key === 'popup' && /^(yes|1|true)?$/iu.test(raw)) {
      explicitPopup = true
    }
  }
  return {
    ...width === undefined ? {} : { width },
    ...height === undefined ? {} : { height },
    explicitPopup,
  }
}

/**
 * Whether an HTTP(S) popup target looks like an identity flow. This is a
 * fallback for providers that call `window.open` without sizing features but
 * still complete the flow by posting back to `window.opener`.
 */
export function isLikelyOAuthPopupUrl(url: string): boolean {
  const parsed = parsedUrl(url)
  if (parsed === undefined || !/^https?:$/u.test(parsed.protocol)) return false
  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname.toLowerCase()
  if (/(^|\.)accounts\.google\.com$/u.test(host)) return true
  if (/(^|\.)login\.microsoftonline\.com$/u.test(host)) return true
  if (/(^|\.)appleid\.apple\.com$/u.test(host)) return true
  if (/(^|\.)github\.com$/u.test(host) && path.includes('/login/oauth')) return true
  return /(?:^|\/)(?:oauth2?|openid|oidc|saml|sso|authorize|authenticate)(?:\/|$)/u.test(path)
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

/** Decide whether a window-open request becomes a tab, a bounded popup, an external handoff, or nothing. */
export function routePopupOpen(details: PopupOpenDetails): PopupRoute {
  const url = details.url
  const parsed = parsedUrl(url)
  const features = parsePopupFeatures(details.features)
  const blankPopup = url === '' || url === 'about:blank' || url === 'about:blank#blocked'
  if (blankPopup) {
    if (!features.explicitPopup) return { kind: 'deny' }
    return {
      kind: 'popup',
      width: clamp(features.width ?? 560, 360, 1400),
      height: clamp(features.height ?? 680, 320, 1000),
    }
  }
  const external = externalProtocolKind(url)
  if (external === 'blocked' || external === 'invalid') return { kind: 'deny' }
  if (external === 'external') return { kind: 'external' }
  if ((parsed === undefined || !/^https?:$/u.test(parsed.protocol)) && !blankPopup) return { kind: 'deny' }
  if (!features.explicitPopup && !isLikelyOAuthPopupUrl(url)) return { kind: 'tab' }
  return {
    kind: 'popup',
    width: clamp(features.width ?? 560, 360, 1400),
    height: clamp(features.height ?? 680, 320, 1000),
  }
}

function ipv4Private(octets: readonly number[]): boolean {
  const first = octets[0] ?? -1
  const second = octets[1] ?? -1
  return first === 10
    || first === 127
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 169 && second === 254)
    || (first === 100 && second >= 64 && second <= 127)
}

/** Whether a certificate prompt may be offered for this host at all. Public HTTPS never gets one. */
export function isPrivateIntranetUrl(url: string): boolean {
  const parsed = parsedUrl(url)
  if (parsed === undefined || parsed.protocol !== 'https:') return false
  let host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (/\.(?:local|lan|internal|intranet|corp|home)$/u.test(host)) return true
  const mapped = host.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u)
  if (mapped?.[1] !== undefined) {
    const octets = mapped[1].split('.').map(part => Number(part))
    return ipv4Private(octets)
  }
  const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u)
  if (mappedHex !== null) {
    const high = Number.parseInt(mappedHex[1], 16)
    const low = Number.parseInt(mappedHex[2], 16)
    return ipv4Private([high >> 8, high & 255, low >> 8, low & 255])
  }
  if (host.includes(':')) {
    return host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')
  }
  if (/^[^.]+$/u.test(host)) return true
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u)
  if (ipv4 !== null) {
    const octets = ipv4.slice(1).map(part => Number(part))
    if (octets.every(part => part >= 0 && part <= 255)) return ipv4Private(octets)
  }
  return false
}

/** Certificate exceptions are keyed by origin, so a port or host change asks again. */
export function certificateTrustKey(url: string): string | undefined {
  const parsed = parsedUrl(url)
  if (parsed === undefined || parsed.protocol !== 'https:') return undefined
  return `${parsed.protocol}//${parsed.host.toLowerCase()}`
}

/** Chromium certificate failures surface as net error text; keep the check deliberately broad. */
export function isCertificateFailure(errorDescription: string): boolean {
  return /cert|ssl|tls/iu.test(errorDescription)
}

/** True for the data-url recovery documents this module creates. */
export function isStabilityPageUrl(url: string): boolean {
  return url.startsWith(STABILITY_DATA_URL_PREFIX)
}

/** Read the recovery-page action encoded in its fragment, if the URL is one of those documents. */
export function stabilityActionFromUrl(url: string): 'retry' | 'proceed' | undefined {
  if (!isStabilityPageUrl(url)) return undefined
  if (url.endsWith(STABILITY_RETRY_HASH)) return 'retry'
  if (url.endsWith(STABILITY_PROCEED_HASH)) return 'proceed'
  return undefined
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function explainFailure(detail: string): string {
  if (/ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED/iu.test(detail)) return 'The site could not be found. Check the address and your network connection.'
  if (/ERR_TIMED_OUT/iu.test(detail)) return 'The site took too long to respond.'
  if (/ERR_CONNECTION_REFUSED/iu.test(detail)) return 'The site refused the connection.'
  if (/ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED/iu.test(detail)) return 'The connection was interrupted before the page finished loading.'
  if (isCertificateFailure(detail)) return 'The secure connection could not be verified.'
  return 'The page could not be loaded.'
}

export interface StabilityPageOptions {
  readonly kind: 'load-error' | 'certificate-warning' | 'crash'
  readonly targetUrl: string
  readonly detail: string
  readonly canProceed: boolean
}

/**
 * Build a self-contained recovery document. Actions are fragment links rather
 * than JavaScript so the page has no script surface at all; the host observes
 * the in-page navigation and performs the privileged retry/proceed action.
 */
export function stabilityPageDataUrl(options: StabilityPageOptions): string {
  const target = escapeHtml(options.targetUrl)
  const detail = escapeHtml(options.detail)
  const title = options.kind === 'certificate-warning'
    ? 'This intranet site uses an untrusted certificate'
    : options.kind === 'crash'
      ? 'This tab crashed'
      : 'This page could not be loaded'
  const explanation = options.kind === 'certificate-warning'
    ? 'The certificate could not be verified. Because this is a private or intranet address, you can proceed for this browser session only.'
    : options.kind === 'crash'
      ? 'The renderer process stopped responding or exited. Reload the tab to restore the page.'
      : explainFailure(options.detail)
  const proceed = options.kind === 'certificate-warning' && options.canProceed
    ? `<a class="button warning" href="${STABILITY_PROCEED_HASH}">Proceed to this intranet site (this session only)</a>`
    : ''
  const retryLabel = options.kind === 'crash' ? 'Reload' : 'Retry'
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light dark; font-family: system-ui, "Segoe UI", sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
main { width: min(560px, calc(100vw - 48px)); padding: 32px 0; }
h1 { margin: 0 0 12px; font-size: 24px; line-height: 1.25; font-weight: 650; }
p { margin: 0 0 12px; line-height: 1.5; color: color-mix(in srgb, CanvasText 78%, Canvas); }
.url { overflow-wrap: anywhere; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
.detail { font-size: 12px; opacity: .78; }
.actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 24px; }
.button { display: inline-block; border: 1px solid color-mix(in srgb, CanvasText 24%, transparent); border-radius: 7px; padding: 9px 14px; color: inherit; text-decoration: none; font-size: 14px; }
.button:hover { background: color-mix(in srgb, CanvasText 7%, transparent); }
.warning { border-color: #b26a00; }
</style>
</head>
<body data-dsh-target="${encodeURIComponent(options.targetUrl)}">
<main>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(explanation)}</p>
<p class="url">${target}</p>
<p class="detail">${detail}</p>
<div class="actions">
<a class="button" href="${STABILITY_RETRY_HASH}">${retryLabel}</a>
${proceed}
</div>
</main>
</body>
</html>`
  return STABILITY_DATA_URL_PREFIX + encodeURIComponent(html)
}
