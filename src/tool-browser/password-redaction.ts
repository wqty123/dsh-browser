/**
 * Password-input detection and redaction helpers for model-visible tool outputs, traces and logs.
 * @module dsh-browser/tool-browser/password-redaction
 */

/** Hidden/length marker emitted instead of password plaintext. */
export function hiddenPasswordMarker(text: string): string {
  return `[hidden password, ${text.length} chars]`
}

/**
 * Replace verbatim and JSON-escaped occurrences of a known password secret in diagnostic,
 * worker-formatted JSON, or error text with its hidden/length marker.
 * Call only when the input is known or targeted as a password.
 */
export function scrubSecret(message: string, secret: string): string {
  if (secret === '') return message
  const marker = hiddenPasswordMarker(secret)
  let out = message.includes(secret) ? message.split(secret).join(marker) : message
  const jsonEscaped = JSON.stringify(secret).slice(1, -1)
  if (jsonEscaped !== secret && out.includes(jsonEscaped)) {
    out = out.split(jsonEscaped).join(marker)
  }
  return out
}

/** Scrub a list of known secrets (longest first so substrings do not fragment matches). */
export function scrubSecrets(message: string, secrets: Iterable<string>): string {
  const ordered = [...new Set(secrets)].filter(secret => secret !== '').sort((a, b) => b.length - a.length)
  let out = message
  for (const secret of ordered) out = scrubSecret(out, secret)
  return out
}

const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g
const WORD_CHAR_RE = /[A-Za-z0-9_]/

function scrubShortToken(message: string, needle: string, marker: string): string {
  if (needle === '' || !message.includes(needle)) return message
  const escaped = needle.replace(REGEX_META_RE, '\\$&')
  // Allow JSON-escaped whitespace (\n, \t, \r, \f, \b) as a left boundary so
  // worker-serialized strings like "\t739" still redact the short PIN.
  const left = WORD_CHAR_RE.test(needle[0]!) ? '(?:(?<![A-Za-z0-9_])|(?<=\\\\[ntrfb]))' : ''
  const right = WORD_CHAR_RE.test(needle[needle.length - 1]!) ? '(?![A-Za-z0-9_])' : ''
  return message.replace(new RegExp(`${left}${escaped}${right}`, 'g'), marker)
}

/**
 * Scrub secrets from general cell output lines:
 * - Secrets of 4+ chars are replaced verbatim and in JSON-escaped form anywhere they appear.
 * - Shorter confirmed secrets (e.g. 1-3 char PINs) require alphanumeric token boundaries so
 *   standalone/quoted leaks (`pin=739`, `"739"`) are redacted without corrupting unrelated
 *   identifiers (`ORDER-73945`).
 */
export function scrubOutputSecrets(message: string, secrets: Iterable<string>): string {
  const ordered = [...new Set(secrets)].filter(secret => secret !== '').sort((a, b) => b.length - a.length)
  let out = message
  for (const secret of ordered) {
    if (secret.length >= 4) {
      out = scrubSecret(out, secret)
    } else {
      const marker = hiddenPasswordMarker(secret)
      out = scrubShortToken(out, secret, marker)
      const jsonEscaped = JSON.stringify(secret).slice(1, -1)
      if (jsonEscaped !== secret) out = scrubShortToken(out, jsonEscaped, marker)
    }
  }
  return out
}

/**
 * Fallback heuristic when the provider did not report the target element's actual DOM type
 * (e.g. a minimal provider double, or an error thrown before the element was inspected).
 * Matches explicit password attributes/names/labels without over-redacting ordinary inputs.
 */
const PASSWORD_TARGET_RE = /type\s*=\s*["']?password["']?|(?:^|[^a-z])(?:pass(?:word|wd|phrase|code)|pwd)(?:$|[^a-z])|密码|口令/i
const PASSWORD_CAMEL_RE = /(?:Password|Passwd|Passphrase|Passcode|Pwd)(?:$|[^a-z])/

export interface PasswordTargetLike {
  readonly by?: unknown
  readonly value?: unknown
  readonly selector?: unknown
  readonly name?: unknown
  readonly label?: unknown
  readonly placeholder?: unknown
}

export function isLikelyPasswordTarget(target: PasswordTargetLike | string | undefined): boolean {
  if (target === undefined) return false
  if (typeof target === 'string') return PASSWORD_TARGET_RE.test(target) || PASSWORD_CAMEL_RE.test(target)
  if (target === null || typeof target !== 'object') return false
  const parts = [target.value, target.selector, target.name, target.label, target.placeholder]
  return parts.some(part => typeof part === 'string' && (PASSWORD_TARGET_RE.test(part) || PASSWORD_CAMEL_RE.test(part)))
}

/**
 * Fallback heuristic for `dsh_browser_fill` field specs (`{ selector, name, label, placeholder, value }`).
 * Never inspects `field.value`, because that is the text being entered into the field rather than a locator.
 */
export function isLikelyPasswordField(field: PasswordTargetLike | undefined): boolean {
  if (field === undefined || field === null || typeof field !== 'object') return false
  const parts = [field.selector, field.name, field.label, field.placeholder]
  return parts.some(part => typeof part === 'string' && (PASSWORD_TARGET_RE.test(part) || PASSWORD_CAMEL_RE.test(part)))
}

/**
 * Read the provider's explicit `sensitive` verdict when present:
 * - `true`: actual DOM target is `<input type="password">`
 * - `false`: actual DOM target was inspected and is NOT a password input
 * - `undefined`: provider did not report DOM input type
 */
export function sensitiveVerdict(result: unknown): boolean | undefined {
  if (result === null || typeof result !== 'object') return undefined
  const flag = (result as { sensitive?: unknown }).sensitive
  return typeof flag === 'boolean' ? flag : undefined
}

/**
 * Decide whether an input operation targeted a password field, preferring the provider's
 * actual DOM input-type verdict and falling back to target heuristics only when unavailable.
 */
export function isPasswordInput(result: unknown, target?: PasswordTargetLike | string): boolean {
  const verdict = sensitiveVerdict(result)
  if (verdict !== undefined) return verdict
  return isLikelyPasswordTarget(target)
}

/** Decide whether a `dsh_browser_fill` field targeted a password input without inspecting `field.value`. */
export function isPasswordField(result: unknown, field?: PasswordTargetLike): boolean {
  const verdict = sensitiveVerdict(result)
  if (verdict !== undefined) return verdict
  return isLikelyPasswordField(field)
}

/** Scrub a secret from an Error's message (preserving code/cause when present) before rethrowing. */
export function scrubError(error: unknown, secrets: Iterable<string>): unknown {
  if (error instanceof Error) {
    const cleaned = scrubSecrets(error.message, secrets)
    if (cleaned === error.message) return error
    const next = new Error(cleaned, { cause: error.cause })
    next.name = error.name
    if ('code' in error) (next as Error & { code?: unknown }).code = (error as Error & { code?: unknown }).code
    return next
  }
  return scrubSecrets(String(error), secrets)
}
