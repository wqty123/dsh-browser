/** Download cap: the body crosses CDP as base64 JSON; bound renderer and host memory. */
export const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024

/**
 * Page-context download expression shared by carriers that expose authenticated fetches but no
 * browser-native download pipeline. `credentials: 'include'` is the point of running inside the
 * page: the carrier's login state travels with the request. CORS remains a documented boundary.
 */
export function pageFetchDownloadExpression(url: string, maxBytes = MAX_DOWNLOAD_BYTES): string {
  return `(async () => {
    const r = await fetch(${JSON.stringify(url)}, { credentials: 'include' })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const declared = Number(r.headers.get('content-length') || 0)
    if (declared > ${String(maxBytes)}) throw new Error('download too large (limit ' + ${String(maxBytes)} + ' bytes, declared ' + declared + ')')
    if (!r.body || typeof r.body.getReader !== 'function') {
      const b = await r.arrayBuffer()
      const bytes = new Uint8Array(b)
      if (bytes.length > ${String(maxBytes)}) throw new Error('download too large (limit ' + ${String(maxBytes)} + ' bytes, got ' + bytes.length + ')')
      let bin = ''
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
      return btoa(bin)
    }
    const reader = r.body.getReader()
    const chunks = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > ${String(maxBytes)}) {
        await reader.cancel()
        throw new Error('download too large (limit ' + ${String(maxBytes)} + ' bytes, got ' + total + ')')
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(total)
    let off = 0
    for (const c of chunks) { bytes.set(c, off); off += c.length }
    let bin = ''
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
    return btoa(bin)
  })()`
}

/** Unwrap a Runtime.evaluate download answer, preserving the page-side failure when one exists. */
export function pageDownloadBase64(result: Record<string, unknown>): string {
  const value = (result.result as { value?: unknown } | undefined)?.value
  if (typeof value === 'string') return value
  const detail = result.exceptionDetails as { exception?: { description?: string }; text?: string } | undefined
  throw new Error(`download failed: ${detail?.exception?.description ?? detail?.text ?? 'no data'}`)
}
