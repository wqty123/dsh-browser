/**
 * Stable key for deciding whether two HTTP(S) URLs name the same open page.
 *
 * Scheme, host, path (trailing slash is spelling) and query decide document identity.
 * A fragment is intentionally KEPT: SPA hash routes address different views of the same
 * document, so stripping `#/settings` made the next route adopt the previous tab.
 * @module dsh-browser/browser/url-key
 */
export function urlKey(raw: string): string | undefined {
  if (raw === '' || raw === 'about:blank') return undefined
  try {
    const parsed = new URL(raw)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}${parsed.hash}`
  } catch {
    return undefined
  }
}
