// Electron carrier download through Chromium's session network stack.
//
// `session.fetch()` is not evidence-capable: Electron documents its Response `.url` as
// incorrect, so it cannot prove which origin served redirected bytes. `net.request()` exposes
// the redirect chain explicitly and still uses the view's session cookies when
// `credentials: 'include'` is set. This helper is shared by the embedded host and desktop
// bridge so both carriers carry the same proof semantics.
import { Readable } from 'node:stream'
import { commitWebStreamNoReplace } from './download-commit.mjs'

function contentLength(headers) {
  const value = headers?.['content-length']
  const first = Array.isArray(value) ? value[0] : value
  if (first === undefined) return 0
  return Number(first)
}


/**
 * The default strict-origin-when-cross-origin referrer a page-context fetch would have sent.
 * `net.request` is process-level and has no implicit initiating document, so the caller passes
 * the document URL explicitly. Fragments and credentials never belong in a referrer.
 */
export function downloadReferrer(sourceUrl, targetUrl) {
  try {
    const source = new URL(String(sourceUrl))
    const target = new URL(String(targetUrl))
    if ((source.protocol !== 'http:' && source.protocol !== 'https:')
      || (target.protocol !== 'http:' && target.protocol !== 'https:')) return undefined
    if (source.origin === target.origin) {
      source.username = ''
      source.password = ''
      source.hash = ''
      return source.toString()
    }
    if (source.protocol === 'https:' && target.protocol === 'http:') return undefined
    return `${source.origin}/`
  } catch {
    return undefined
  }
}

function httpOrigin(url) {
  let finalOrigin = ''
  try {
    const parsed = new URL(String(url))
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') finalOrigin = parsed.origin
  } catch {}
  if (finalOrigin === '') throw new Error('download failed: redirect chain did not end at an HTTP(S) origin')
  return finalOrigin
}

/**
 * Download `url` through Electron's network service and commit it without replacement.
 * Redirect mode is manual because silently followed redirects would hide the final origin —
 * the exact fact provenance exists to report. Only HTTP(S) redirect targets are followed.
 *
 * @param {object} net Electron's `net` module.
 * @param {object} session Electron Session whose cookies/cache/proxy carry the request.
 * @param {string} url absolute HTTP(S) URL.
 * @param {string} savePath exclusive local output path.
 * @param {object} options `{ maxBytes, signal }`.
 * @returns network evidence for the committed bytes.
 */
export async function downloadWithElectronNetwork(net, session, url, savePath, options) {
  const maxBytes = options?.maxBytes
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('download requires a byte limit')
  const signal = options?.signal
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('download aborted')
  return await new Promise((resolve, reject) => {
    let request
    let settled = false
    let responseCommitStarted = false
    let currentUrl = url
    let redirected = false
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const fail = error => {
      if (settled) return
      settled = true
      cleanup()
      try { request?.abort() } catch {}
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    const succeed = value => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const onAbort = () => fail(signal.reason instanceof Error ? signal.reason : new Error('download aborted'))

    const commitResponse = async response => {
      const status = Number(response?.statusCode)
      if (!Number.isInteger(status) || status < 100 || status > 599) {
        throw new Error('download failed: Electron did not expose a valid HTTP status')
      }
      if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`)
      const declared = contentLength(response.headers)
      if (declared > maxBytes) throw new Error(`download too large (limit ${maxBytes} bytes, declared ${declared})`)
      const stream = Readable.toWeb(response)
      const network = await commitWebStreamNoReplace(savePath, stream, { maxBytes, signal })
      return {
        mechanism: 'browser-session-network',
        finalOrigin: httpOrigin(currentUrl),
        status,
        redirected,
        ...network,
      }
    }

    try {
      const referrer = downloadReferrer(options?.referrerUrl, url)
      request = net.request({
        url,
        method: 'GET',
        session,
        credentials: 'include',
        redirect: 'manual',
        referrerPolicy: 'strict-origin-when-cross-origin',
        ...referrer === undefined ? {} : { headers: { referer: referrer } },
      })
    } catch (error) {
      fail(error)
      return
    }
    request.on('redirect', (_statusCode, _method, redirectUrl) => {
      if (settled) return
      redirected = true
      try {
        const target = new URL(String(redirectUrl), currentUrl)
        if (target.protocol !== 'http:' && target.protocol !== 'https:') {
          throw new Error(`download failed: refusing redirect to ${target.protocol}`)
        }
        currentUrl = target.toString()
        // Electron cancels a manual redirect unless this is invoked synchronously in the event.
        request.followRedirect()
      } catch (error) {
        fail(error)
      }
    })
    request.on('response', response => {
      if (settled || responseCommitStarted) return
      responseCommitStarted = true
      void commitResponse(response).then(succeed, fail)
    })
    request.on('error', fail)
    request.on('abort', () => fail(new Error('download aborted')))
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      request.end()
    } catch (error) {
      fail(error)
    }
  })
}
