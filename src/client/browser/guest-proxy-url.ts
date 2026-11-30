/** Decide whether a URL is already this app's guest-proxy document URL. */
export function isGuestProxyUrl(url: string, origin: string, guestRoute: string): boolean {
  try {
    const candidate = new URL(url, origin)
    return candidate.origin === origin && candidate.pathname === guestRoute
  } catch {
    return false
  }
}
