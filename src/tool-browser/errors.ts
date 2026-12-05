/**
 * Structured failures of the dsh_browser_* tools.
 *
 * DSH records `error: { name, code }` on `tool/result` only for a thrown `HarnessError`, and PTC
 * programs see the same class, so every browser tool failure leaves as one.
 * @module dsh-browser/tool-browser/errors
 */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { BROWSER_ERROR_TAXONOMY, type BrowserErrorTaxonomyEntry } from '../compat/error-codes.ts'
import { BrowserError } from '../browser/types.ts'


const taxonomyByCode = new Map(BROWSER_ERROR_TAXONOMY.map(entry => [entry.code, entry] as const))

export function browserErrorTaxonomy(code: string): BrowserErrorTaxonomyEntry | undefined {
  return taxonomyByCode.get(code)
}

export type BrowserToolErrorCode =
  | 'BROWSER_TAKEOVER_PENDING'
  | 'BROWSER_UNKNOWN_TOOL_GROUP'
  | 'BROWSER_TOOL_FAILED'
  | (string & {})


/** Create an ordinary error carrying the machine-readable fields the tool wrapper preserves. */
export function codedError(message: string, code: string, errorClass?: string): Error & { code: string; errorClass?: string } {
  const error = new Error(message) as Error & { code: string; errorClass?: string }
  error.code = code
  if (errorClass !== undefined) error.errorClass = errorClass
  return error
}

/** A browser tool failure with a stable code; the message is what the model sees. */
export class BrowserToolError extends HarnessError {
  declare readonly code: BrowserToolErrorCode
  readonly reasonCode?: string
  readonly messageKey?: string
  readonly userAction?: BrowserErrorTaxonomyEntry['userAction']
  readonly errorClass?: string
  constructor(message: string, code: BrowserToolErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'BrowserToolError'
    const taxonomy = browserErrorTaxonomy(code)
    if (taxonomy !== undefined) {
      this.reasonCode = taxonomy.reasonCode
      this.messageKey = taxonomy.messageKey
      if (taxonomy.userAction !== undefined) this.userAction = taxonomy.userAction
    }
  }
}


const EXPLICIT_ERROR_CLASSES = [
  'repeated_failure', 'invalid_typed_value', 'invalid_file_reference', 'unknown_file_grant', 'stale_file_grant',
  'invalid_ref_root', 'invalid_regex', 'invalid_target', 'missing_target', 'too_many_fields', 'missing_value',
  'ambiguous_ref', 'stale_ref', 'not_found', 'not_visible', 'not_enabled', 'not_editable', 'covered', 'ambiguous',
]

/**
 * Best-effort stable class for older validation/carrier messages that predate explicit errorClass.
 * Explicit carrier/tool classes win; inference only fills the gap and deliberately stays broad.
 */
function inferErrorClass(message: string): string | undefined {
  for (const known of EXPLICIT_ERROR_CLASSES) if (message.includes(known + ':') || message.includes(known + ' ')) return known
  if (/timed out|timeout/iu.test(message)) return 'timeout'
  if (/service unavailable|no controllable sidebar|cannot safely load|awaiting human takeover/iu.test(message)) return 'service_unavailable'
  if (/switched off|refusing|refused|disabled|requires an active agent turn/iu.test(message)) return 'policy_denied'
  if (/stale|unknown or expired|changed while reading|file changed/iu.test(message)) return 'stale_input'
  if (/invalid|missing|required|needs|must|empty|unknown|outside|over the .*limit|malformed|exactly one/iu.test(message)) return 'invalid_input'
  return undefined
}

function withErrorClass<T extends BrowserToolError>(converted: T, source: unknown): T {
  const explicit = (source as { errorClass?: unknown } | null)?.errorClass
  const errorClass = typeof explicit === 'string' && explicit !== ''
    ? explicit
    : source instanceof Error ? inferErrorClass(source.message) : undefined
  if (errorClass !== undefined) Object.defineProperty(converted, 'errorClass', { value: errorClass, configurable: true })
  return converted
}

/**
 * The error a browser tool rethrows: browser-domain HarnessErrors with a registered taxonomy code
 * become BrowserToolError so their reason/userAction metadata travels with the failure; other
 * HarnessErrors and cancellations stay unchanged. Anything else keeps the same message, gains the
 * original as `cause`, and uses its own string `code` (e.g. `BROWSER_BRIDGE_VERSION_MISMATCH`) or
 * `BROWSER_TOOL_FAILED`.
 * @param error - what the tool threw.
 * @param signal - the call's abort signal, if any.
 */
export function toBrowserToolError(error: unknown, signal?: AbortSignal): unknown {
  if (error instanceof BrowserToolError) return error
  if (error instanceof BrowserError) {
    const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'BROWSER_TOOL_FAILED'
    if (browserErrorTaxonomy(code) !== undefined) return withErrorClass(new BrowserToolError(error.message, code, { cause: error }), error)
    return error
  }
  if (error instanceof HarnessError) return error
  if (signal?.aborted === true) return error
  if (error instanceof Error && error.name === 'AbortError') return error
  const message = error instanceof Error ? error.message : String(error)
  const own = (error as { code?: unknown } | null)?.code
  const code = typeof own === 'string' && own !== '' ? own : 'BROWSER_TOOL_FAILED'
  return withErrorClass(new BrowserToolError(message, code, { cause: error }), error)
}
