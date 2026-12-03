import { Buffer } from 'node:buffer'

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


/** Raw bytes per download chunk; base64 keeps every CDP reply far below browser websocket caps. */
export const DOWNLOAD_JOB_CHUNK_BYTES = 4 * 1024 * 1024

/**
 * Start an authenticated download inside the page without holding one CDP call open for the
 * network transfer. The page owns the in-flight job; the host polls it and then reads bounded
 * chunks, so slow downloads do not look like hung CDP commands and large downloads do not cross
 * the websocket as one frame.
 */
export function pageDownloadStartExpression(url: string, jobId: string, maxBytes = MAX_DOWNLOAD_BYTES): string {
  return `(() => {
    const id = ${JSON.stringify(jobId)}
    const jobs = window.__dshBrowserDownloads ??= new Map()
    const controller = new AbortController()
    const job = { status: 'running', size: 0, error: '', blob: null, controller }
    jobs.set(id, job)
    ;(async () => {
      const r = await fetch(${JSON.stringify(url)}, { credentials: 'include', signal: controller.signal })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      const declared = Number(r.headers.get('content-length') || 0)
      if (declared > ${String(maxBytes)}) throw new Error('download too large (limit ' + ${String(maxBytes)} + ' bytes, declared ' + declared + ')')
      const parts = []
      let total = 0
      if (!r.body || typeof r.body.getReader !== 'function') {
        const bytes = new Uint8Array(await r.arrayBuffer())
        total = bytes.length
        if (total > ${String(maxBytes)}) throw new Error('download too large (limit ' + ${String(maxBytes)} + ' bytes, got ' + total + ')')
        parts.push(bytes)
      } else {
        const reader = r.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.length
          if (total > ${String(maxBytes)}) {
            await reader.cancel()
            throw new Error('download too large (limit ' + ${String(maxBytes)} + ' bytes, got ' + total + ')')
          }
          parts.push(value)
        }
      }
      job.blob = new Blob(parts)
      job.size = total
      job.status = 'ready'
    })().catch(error => {
      job.status = 'error'
      job.error = error instanceof Error ? error.message : String(error)
    })
    return id
  })()`
}

/** Poll the state of a page-owned download job. */
export function pageDownloadStatusExpression(jobId: string): string {
  return `(() => {
    const job = window.__dshBrowserDownloads?.get(${JSON.stringify(jobId)})
    if (!job) return { status: 'missing', size: 0, error: '' }
    return { status: job.status, size: job.size, error: job.error }
  })()`
}

/** Read one bounded base64 chunk from a ready page-owned download job. */
export function pageDownloadChunkExpression(jobId: string, offset: number, length = DOWNLOAD_JOB_CHUNK_BYTES): string {
  return `(async () => {
    const job = window.__dshBrowserDownloads?.get(${JSON.stringify(jobId)})
    if (!job) throw new Error('download job is missing')
    if (job.status !== 'ready' || !job.blob) throw new Error('download job is not ready')
    const start = ${String(offset)}
    const end = Math.min(start + ${String(length)}, job.size)
    const bytes = new Uint8Array(await job.blob.slice(start, end).arrayBuffer())
    let bin = ''
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
    return btoa(bin)
  })()`
}

/** Drop the page-owned job and its Blob after success or failure. */
export function pageDownloadDiscardExpression(jobId: string): string {
  return `(() => {
    const jobs = window.__dshBrowserDownloads
    const job = jobs?.get(${JSON.stringify(jobId)})
    if (job) {
      job.controller?.abort()
      job.blob = null
    }
    jobs?.delete(${JSON.stringify(jobId)})
    return true
  })()`
}

/** Unwrap a Runtime.evaluate value, preserving the page-side failure when one exists. */
export function pageDownloadValue<T>(result: Record<string, unknown>): T {
  const value = (result.result as { value?: unknown } | undefined)?.value
  if (value !== undefined) return value as T
  const detail = result.exceptionDetails as { exception?: { description?: string }; text?: string } | undefined
  throw new Error(`download failed: ${detail?.exception?.description ?? detail?.text ?? 'no data'}`)
}

export interface PageDownloadStatus {
  readonly status: 'running' | 'ready' | 'error' | 'missing'
  readonly size: number
  readonly error: string
}

/** Validate the page-reported ready size before it can determine host work or allocation. */
export function pageDownloadSize(status: PageDownloadStatus, maxBytes = MAX_DOWNLOAD_BYTES): number {
  if (!Number.isInteger(status.size) || status.size < 0 || status.size > maxBytes) {
    throw new Error('download failed: page reported an invalid size')
  }
  return status.size
}

/** Decode one page chunk only when its encoded and decoded sizes match the bounded expectation. */
export function pageDownloadChunkBytes(result: Record<string, unknown>, expected: number): Buffer {
  const encoded = pageDownloadBase64(result)
  if (encoded.length > Math.ceil(expected / 3) * 4) throw new Error('download failed: page returned an oversized chunk')
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length !== expected) throw new Error('download failed: page returned a chunk length mismatch')
  return bytes
}

/** Unwrap a Runtime.evaluate base64 download answer, preserving the page-side failure when one exists. */
export function pageDownloadBase64(result: Record<string, unknown>): string {
  const value = pageDownloadValue<unknown>(result)
  if (typeof value === 'string') return value
  throw new Error('download failed: no data')
}
