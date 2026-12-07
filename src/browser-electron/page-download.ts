import { Buffer } from 'node:buffer'

/** Download cap: the body crosses CDP as base64 JSON; bound renderer and host memory. */
export const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024

/** Raw bytes per download chunk; base64 keeps every CDP reply far below browser websocket caps. */
export const DOWNLOAD_JOB_CHUNK_BYTES = 4 * 1024 * 1024

/**
 * Start an authenticated download in the caller-chosen JavaScript execution context without
 * holding one CDP call open for the network transfer. Security-sensitive carriers pass a fresh
 * isolated world; the context owns the in-flight job, the host polls it and then reads bounded
 * chunks, so slow downloads do not look like hung CDP commands and large downloads do not cross
 * the websocket as one frame.
 */
export function pageDownloadStartExpression(url: string, jobId: string, maxBytes = MAX_DOWNLOAD_BYTES): string {
  return `(() => {
    const id = ${JSON.stringify(jobId)}
    const jobs = window.__dshBrowserDownloads ??= new Map()
    const controller = new AbortController()
    const job = { status: 'running', size: 0, error: '', blob: null, controller, responseUrl: '', httpStatus: 0, redirected: false, serviceWorkerControlled: navigator.serviceWorker?.controller != null }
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
      job.serviceWorkerControlled = job.serviceWorkerControlled === true || navigator.serviceWorker?.controller != null
      job.responseUrl = typeof r.url === 'string' ? r.url : ''
      job.httpStatus = Number(r.status)
      job.redirected = r.redirected === true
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
    if (!job) return { status: 'missing', size: 0, error: '', responseUrl: '', httpStatus: 0, redirected: false, serviceWorkerControlled: false }
    return { status: job.status, size: job.size, error: job.error, responseUrl: job.responseUrl, httpStatus: job.httpStatus, redirected: job.redirected, serviceWorkerControlled: job.serviceWorkerControlled === true }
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
  readonly responseUrl?: string
  readonly httpStatus?: number
  readonly redirected?: boolean
  readonly serviceWorkerControlled?: boolean
}

/** Validate the response facts a download job reports before they become provenance evidence. */
export function pageDownloadResponseFacts(status: PageDownloadStatus): { finalOrigin: string; status: number; redirected: boolean } {
  let finalOrigin = ''
  try {
    const finalUrl = new URL(String(status.responseUrl ?? ''))
    if (finalUrl.protocol === 'http:' || finalUrl.protocol === 'https:') finalOrigin = finalUrl.origin
  } catch {
    // Refused below.
  }
  if (finalOrigin === '') throw new Error('download failed: the response did not expose an HTTP(S) final origin')
  if (!Number.isInteger(status.httpStatus) || status.httpStatus! < 100 || status.httpStatus! > 599) {
    throw new Error('download failed: the response did not expose a valid HTTP status')
  }
  if (typeof status.redirected !== 'boolean') throw new Error('download failed: the response did not expose redirect evidence')
  return { finalOrigin, status: status.httpStatus!, redirected: status.redirected }
}


/** Whether the document was controlled by a service worker at either end of the transfer. */
export function pageDownloadServiceWorkerControlled(status: PageDownloadStatus): boolean {
  if (typeof status.serviceWorkerControlled !== 'boolean') {
    throw new Error('download failed: the response did not expose service-worker evidence')
  }
  return status.serviceWorkerControlled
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
