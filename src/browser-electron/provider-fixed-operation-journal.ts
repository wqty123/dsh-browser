/**
 * Journal evidence for fixed page operations. The generated page script is carrier
 * implementation detail; the journal records the semantic operation, with credential-like
 * values and file bytes removed before anything can reach history or replay.
 * @module dsh-browser/browser-electron/provider-fixed-operation-journal
 */

import type { BrowserPageOperationRequest } from '../browser/types.ts'

export interface FixedOperationJournalSpec {
  readonly action: string
  readonly params: Record<string, unknown>
}

function redactQueryAndHash(value: string): string {
  const path = String(value).split('#', 1)[0] ?? ''
  const queryAt = path.indexOf('?')
  if (queryAt === -1) return path
  const query = path.slice(queryAt + 1).split('&').map(part => `${part.split('=', 1)[0]}=[redacted]`).join('&')
  return `${path.slice(0, queryAt)}?${query}`
}

function hasCredentialShapedText(input: string): boolean {
  const beforeQuery = input.split(/[?#]/u, 1)[0] ?? ''
  return /[\\/]{2}[^/?#\\]*@/u.test(beforeQuery)
    || /[^\s/?#@\\]+:[^\s/?#@\\]*@/u.test(beforeQuery)
}

function evidenceUrl(value: string): string {
  // Match URL parser preprocessing before deciding what the reference is: leading/trailing
  // C0 controls and spaces vanish, and ASCII tab/newline/carriage-return are removed everywhere.
  const input = value
    .replace(/^[\u0000-\u0020]+/u, '')
    .replace(/[\u0000-\u0020]+$/u, '')
    .replace(/[\t\n\r]/gu, '')
  const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(input) || input.startsWith('//')
  if (!absolute) {
    // A pasted absolute URL with a unicode-space prefix is a relative reference to the URL
    // parser, but its text can still carry the pasted userinfo. Never retain credential-shaped
    // text merely because the reference did not resolve as an authority.
    return hasCredentialShapedText(input) ? '[redacted-url]' : redactQueryAndHash(input)
  }
  try {
    const url = new URL(input, 'https://journal.invalid')
    url.username = ''
    url.password = ''
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, '[redacted]')
    return url.toString()
  } catch {
    return hasCredentialShapedText(input) ? '[redacted-url]' : redactQueryAndHash(input)
  }
}

function base64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(base64.length / 4) * 3 - padding)
}

/**
 * Semantic journal evidence for a fixed operation, or undefined for probe/read infrastructure
 * that is not a user operation. No returned params contain request bodies, header values, or
 * file bytes: those belong to the operation invocation, never to a replayable journal.
 */
export function fixedOperationJournal(request: BrowserPageOperationRequest): FixedOperationJournalSpec | undefined {
  if (request.operation === 'fetch') {
    return {
      action: 'fetch',
      params: {
        url: evidenceUrl(request.url),
        method: request.init.method ?? 'GET',
        headerCount: Object.keys(request.init.headers ?? {}).length,
        ...request.init.body !== undefined ? { bodyChars: request.init.body.length } : {},
      },
    }
  }
  if (request.operation === 'upload') {
    const target = request.target as typeof request.target & { readonly index?: unknown }
    return {
      action: 'upload',
      params: {
        target: {
          by: target.by,
          value: target.value,
          ...typeof target.index === 'number' ? { index: target.index } : {},
        },
        file: {
          name: request.file.name,
          mime: request.file.mime,
          bytes: base64Bytes(request.file.base64),
        },
      },
    }
  }
  return undefined
}

/** Summarize the fixed operation's own result envelope without copying its response body. */
export function fixedOperationEvidence(
  request: BrowserPageOperationRequest,
  value: unknown,
): { readonly ok: boolean; readonly result?: string; readonly error?: string } {
  if (typeof value !== 'string') return { ok: true }
  let parsed: Record<string, unknown>
  try { parsed = JSON.parse(value) as Record<string, unknown> } catch { return { ok: true } }
  if (parsed === null || typeof parsed !== 'object') return { ok: true }
  if (request.operation === 'fetch') {
    const status = Number(parsed.status) || 0
    const bytes = typeof parsed.body === 'string' ? parsed.body.length : 0
    const ok = parsed.ok === true
    const summary = `HTTP ${status}; ${bytes} body chars`
    return ok ? { ok: true, result: summary } : { ok: false, error: summary }
  }
  if (request.operation === 'upload') {
    const ok = parsed.ok === true
    if (ok) return { ok: true, result: `${String(parsed.name ?? '')} (${Number(parsed.size) || 0} bytes)` }
    return { ok: false, error: String(parsed.reason ?? 'upload failed') }
  }
  return { ok: true }
}
