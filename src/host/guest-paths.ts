import { GUEST_ACCESS_PARAM, GUEST_ROUTE } from '../../assets/browser-policy.mjs'

/**
 * Encode a target URL for the proxy prefix.
 * @param target - absolute http(s) URL.
 * @param accessToken - opaque-guest capability to preserve in the rewritten reference.
 * @returns the path the iframe navigates to.
 */
export function guestPath(target: string, accessToken = '', extraQuery = ''): string {
  // The host's route registry only registers EXACT paths, so the target rides in a query parameter
  // instead of the path. Every rewritten reference keeps the same shape, including the opaque-guest capability.
  return `${GUEST_ROUTE}?u=${encodeURIComponent(target)}` + (accessToken === '' ? '' : `&${GUEST_ACCESS_PARAM}=${encodeURIComponent(accessToken)}`)
    + (/^(?:&[a-z-]+=[^&\s]*)+$/iu.test(extraQuery) ? extraQuery : '')
}

/**
 * Decode a request path back to a target URL.
 * @param rawUrl - the incoming request URL (path + query).
 * @returns the absolute target, or undefined when the request is not a canonical proxied URL.
 */
export function guestTarget(rawUrl: string): URL | undefined {
  const index = rawUrl.indexOf('?')
  if (index === -1) return undefined
  const path = rawUrl.slice(0, index)
  if (path !== GUEST_ROUTE) return undefined
  let decoded: string
  try {
    decoded = new URLSearchParams(rawUrl.slice(index + 1)).get('u') ?? ''
  } catch {
    return undefined
  }
  if (decoded === '') return undefined
  try {
    const url = new URL(decoded)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url
  } catch {
    return undefined
  }
}
