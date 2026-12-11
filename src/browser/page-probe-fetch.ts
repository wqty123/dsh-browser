/**
 * Page-context bounded fetch operation used by the fixed pageOperation seam.
 * @module dsh-browser/browser/page-probe-fetch
 */

/** A fetch from the page, so it carries the page's same-origin cookies. */
export function fetchScript(url: string, init: { readonly method?: string; readonly headers?: Readonly<Record<string, string>>; readonly body?: string; readonly timeoutMs?: number; readonly maxBytes?: number; readonly redirect?: 'follow' | 'error' }): string {
  return `(async () => {
    const requested = ${JSON.stringify(init)}; const timeoutMs = Math.max(1000, Number(requested.timeoutMs) || 15000)
    const maxBytes = Math.max(1, Math.min(Number(requested.maxBytes) || 1000000, 10000000))
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const init = Object.assign({ credentials: 'same-origin' }, requested, { signal: controller.signal })
      delete init.timeoutMs; delete init.maxBytes
      // redirect:'error' cannot go straight into the fetch init: the platform rejects the whole
      // promise with a bare TypeError, indistinguishable from a network failure. 'manual' surfaces
      // the redirect as an opaqueredirect response instead, which is honest evidence.
      const blockRedirect = requested.redirect === 'error'
      if (blockRedirect) init.redirect = 'manual'
      const response = await fetch(new URL(${JSON.stringify(url)}, document.baseURI).href, init)
      const redirectEvidence = { redirected: response.redirected === true, pageOrigin: location.origin }
      if (blockRedirect && (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400))) return JSON.stringify({ errorClass: 'redirect_blocked', error: 'redirect blocked: the server answered with a redirect and redirect=error was set; inspect the target before following it', ok: false, status: response.status, statusText: response.statusText, url: response.url, type: response.headers.get('content-type') || '', bytes: 0, chars: 0, truncated: false, body: '', ...redirectEvidence })
      const chunks = []; let total = 0
      if (response.body) {
        const reader = response.body.getReader()
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          total += part.value.byteLength; if (total > maxBytes) {
            try { await reader.cancel() } catch (error) { /* already bounded */ }
            return JSON.stringify({ errorClass: 'too_large', ok: false, status: response.status, statusText: response.statusText, url: response.url, type: response.headers.get('content-type') || '', bytes: total, chars: 0, truncated: true, body: '' })
          }
          chunks.push(part.value)
        }
      }
      const bytes = new Uint8Array(total); let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
      const body = new TextDecoder().decode(bytes)
      const headers = {}
      try {
        response.headers.forEach((value, key) => {
          const lower = String(key).toLowerCase()
          if (/^(set-cookie|authorization|proxy-authorization)$/i.test(lower)) headers[lower] = '[redacted]'
          else if (/^(content-type|content-length|content-encoding|content-language|cache-control|etag|last-modified|location|retry-after)$/i.test(lower)) headers[lower] = String(value).slice(0, 300)
        })
      } catch (error) { /* opaque response headers stay unavailable */ }
      return JSON.stringify({ ok: response.ok, status: response.status, statusText: response.statusText, url: response.url, type: response.headers.get('content-type') || '', bytes: total, chars: body.length, truncated: false, body: body, headers: headers, ...redirectEvidence })
    } catch (error) { const timeout = error && error.name === 'AbortError'
      return JSON.stringify({ errorClass: timeout ? 'timeout' : 'network_failed', error: String((error && error.message) || error), ok: false, status: 0, statusText: '', url: '', type: '', bytes: 0, chars: 0, truncated: false, body: '' })
    } finally { clearTimeout(timer) }
  })()`
}
