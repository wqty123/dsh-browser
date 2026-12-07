/**
 * Credential redaction for captured request/response bodies.
 *
 * These functions are intentionally self-contained: their compiled source is also embedded in the
 * page probe, so the host-side tool boundary and the in-page capture path use the same rules.
 * @module dsh-browser/browser/body-redaction
 */

/** Whether a serialized object/form key names credential material, matching camel/snake/kebab variants. */
export function sensitiveBodyKey(key: unknown): boolean {
  const raw = String(key || '')
  const normalized = raw.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (normalized === '') return false
  if (normalized === 'key' || normalized === 'auth' || normalized === 'session') return true
  if (/(apikey|accesskey|privatekey|authkey|clientkey|encryptionkey|signingkey|sessionid)/.test(normalized)) return true
  if (/(required|timeout|length|count|expiry|expiration|seconds|minutes|enabled|visible|visibility|policy|hint)$/.test(normalized)) return false
  const words = raw
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  const has = (word: string) => words.includes(word)
  if (['password', 'passwd', 'passphrase', 'token', 'secret', 'authorization', 'cookie', 'credential', 'bearer', 'signature', 'jwt', 'csrf'].some(has)) return true
  if (has('session') && ['id', 'token', 'key', 'secret', 'cookie'].some(has)) return true
  const keyAt = words.lastIndexOf('key')
  return keyAt > 0 && words.slice(0, keyAt).some(word => ['api', 'access', 'private', 'auth', 'client', 'encryption', 'signing', 'session'].includes(word))
}

function redactTextOnly(text: string): string {
  return text
    .replace(/(^|[?&#\s;])([^=&#\s;]+)=((?:\[[^\]\s&#,'"{]*\])|[^&#\s;,'"\[\]{}]*)/g, (whole, prefix: string, key: string) => sensitiveBodyKey(key) ? `${prefix}${key}=[redacted]` : whole)
    .replace(/\b(authorization|proxy-authorization|cookie|x-api-key|x-auth-token)(\s*:\s*)([^\r\n,;&]+)/gi, '$1$2[redacted]')
    .replace(/(bearer(?:\s|\\u00(?:20|09|0a|0d))+)[a-z0-9._~+/-]+/gi, '$1[redacted]')
}

function redactJsonLikeKeys(text: string): string {
  const quotedEnd = (start: number): number => {
    const quote = text[start]
    let at = start + 1
    while (at < text.length) {
      if (text[at] === '\\') at += 2
      else if (text[at] === quote) return at + 1
      else at += 1
    }
    return text.length
  }
  const skipSpace = (start: number): number => {
    let at = start
    while (at < text.length && /\s/.test(text[at])) at += 1
    return at
  }
  const valueEnd = (start: number): number => {
    if (text[start] === '"' || text[start] === "'") return quotedEnd(start)
    if (text[start] === '{' || text[start] === '[') {
      let depth = 0
      let at = start
      while (at < text.length) {
        if (text[at] === '"' || text[at] === "'") { at = quotedEnd(at); continue }
        if (text[at] === '{' || text[at] === '[') depth += 1
        else if (text[at] === '}' || text[at] === ']') {
          depth -= 1
          if (depth <= 0) return at + 1
        }
        at += 1
      }
      return text.length
    }
    let at = start
    while (at < text.length && !',}]'.includes(text[at])) at += 1
    return at
  }
  let out = ''
  let copied = 0
  let at = 0
  while (at < text.length) {
    if (text[at] !== '"' && text[at] !== "'") { at += 1; continue }
    const end = quotedEnd(at)
    const colon = skipSpace(end)
    if (text[colon] !== ':') { at = end; continue }
    let key = text.slice(at + 1, Math.max(at + 1, end - 1))
    if (text[at] === '"') try { key = JSON.parse(text.slice(at, end)) as string } catch { /* use the raw key */ }
    if (!sensitiveBodyKey(key)) { at = end; continue }
    const start = skipSpace(colon + 1)
    const finish = valueEnd(start)
    out += text.slice(copied, start) + '"[redacted]"'
    copied = finish
    at = finish
  }
  return out + text.slice(copied)
}

/** Redact credential material in JSON, form-encoded, and header-like text bodies. */
export function redactBodyText(value: unknown): string {
  return redactJsonLikeKeys(redactTextOnly(String(value == null ? '' : value)))
}

/** Page-probe source for the same implementation, assembled after TypeScript compilation. */
export const BODY_REDACTION_SOURCE = [
  sensitiveBodyKey.toString(),
  redactTextOnly.toString(),
  redactJsonLikeKeys.toString(),
  redactBodyText.toString(),
].join('\n')
