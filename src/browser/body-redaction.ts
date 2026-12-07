/**
 * Credential redaction for captured request/response bodies.
 *
 * These functions are intentionally self-contained: their compiled source is also embedded in the
 * page probe, so the host-side tool boundary and the in-page capture path use the same rules.
 * @module dsh-browser/browser/body-redaction
 */

/** Whether a serialized object/form key names credential material, matching camel/snake/kebab variants. */
export function sensitiveBodyKey(key: unknown): boolean {
  const normalized = String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  return normalized === 'key' || normalized === 'auth'
    || /(password|passwd|passphrase|token|secret|authorization|cookie|session|credential|bearer|signature|jwt|csrf)/.test(normalized)
    || /(api|access|private|auth|client|encryption|signing)[a-z0-9]*key/.test(normalized)
}

function redactTextOnly(text: string): string {
  return text
    .replace(/(^|[?&#\s;])([^=&#\s;]+)=([^&#\s;]*)/g, (whole, prefix: string, key: string) => sensitiveBodyKey(key) ? `${prefix}${key}=[redacted]` : whole)
    .replace(/\b(authorization|proxy-authorization|cookie|x-api-key|x-auth-token)(\s*:\s*)([^\r\n,;&]+)/gi, '$1$2[redacted]')
    .replace(/(bearer\s+)[a-z0-9._~+/-]+/gi, '$1[redacted]')
}

function redactJsonSecretTree(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => redactJsonSecretTree(item))
  if (typeof value === 'string') return redactTextOnly(value)
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = sensitiveBodyKey(key) ? '[redacted]' : redactJsonSecretTree(item)
  }
  return out
}

/** Redact credential material in JSON, form-encoded, and header-like text bodies. */
export function redactBodyText(value: unknown): string {
  const text = String(value == null ? '' : value)
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed !== null && typeof parsed === 'object') {
      const redacted = JSON.stringify(redactJsonSecretTree(parsed))
      if (redacted !== JSON.stringify(parsed)) return redacted
    }
  } catch { /* fall through to text redaction for fragments and non-JSON bodies */ }
  return redactTextOnly(text)
    .replace(/("([^"]+)"\s*:\s*)("(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?|true|false|null)/g, (whole, prefix: string, key: string) => sensitiveBodyKey(key) ? `${prefix}"[redacted]"` : whole)
    .replace(/('([^']+)'\s*:\s*)('(?:\\.|[^'\\])*')/g, (whole, prefix: string, key: string) => sensitiveBodyKey(key) ? `${prefix}'[redacted]'` : whole)
}

/** Page-probe source for the same implementation, assembled after TypeScript compilation. */
export const BODY_REDACTION_SOURCE = [
  sensitiveBodyKey.toString(),
  redactTextOnly.toString(),
  redactJsonSecretTree.toString(),
  redactBodyText.toString(),
].join('\n')
