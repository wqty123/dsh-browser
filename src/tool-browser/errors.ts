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
import { sanitizeUnicodeText } from './unicode-text.ts'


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
  readonly retryable?: boolean
  readonly recovery?: string
  constructor(message: string, code: BrowserToolErrorCode, options?: ErrorOptions) {
    super(sanitizeUnicodeText(message), code, options)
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
  if (/target\.index|target\.value|target is required|pass a target|needs a target/iu.test(message)) return 'invalid_target'
  if (/path must be absolute|task workspace must be absolute/iu.test(message)) return 'invalid_path'
  if (/outside the task workspace/iu.test(message)) return 'path_outside_workspace'
  if (/regular file/iu.test(message)) return 'invalid_file'
  if (/over the .*limit|too long|too_many_fields/iu.test(message)) return 'too_large'
  if (/file changed|changed while opening|changed while reading/iu.test(message)) return 'file_changed'
  if (/already bound to/iu.test(message)) return 'file_grant_conflict'
  if (/could not verify the exact page origin/iu.test(message)) return 'origin_unverified'
  if (/page navigated|page changed while/iu.test(message)) return 'page_changed'
  if (/open the target page before granting/iu.test(message)) return 'missing_session'
  if (/requires an active agent turn/iu.test(message)) return 'takeover_unavailable'
  if (/HTTP\/HTTPS URL/iu.test(message)) return 'invalid_url'
  if (/must be string, number, boolean, or url/iu.test(message)) return 'invalid_validation_rule'
  if (/drop fullPage or annotate/iu.test(message)) return 'conflicting_options'
  if (/unknown topic/iu.test(message)) return 'unknown_topic'
  if (/needs the opaque credentialHandle/iu.test(message)) return 'missing_credential_handle'
  if (/not reachable|hidden, or covered/iu.test(message)) return 'covered'
  if (/check failed/iu.test(message)) return 'assertion_failed'
  if (/timed out|timeout/iu.test(message)) return 'timeout'
  if (/service unavailable|no controllable sidebar|cannot safely load|awaiting human takeover/iu.test(message)) return 'service_unavailable'
  if (/switched off|refusing|refused|disabled/iu.test(message)) return 'policy_denied'
  if (/stale|unknown or expired/iu.test(message)) return 'stale_input'
  if (/invalid|missing|required|needs|must|empty|unknown|malformed|exactly one/iu.test(message)) return 'invalid_input'
  return undefined
}


function recoveryHint(errorClass: string | undefined, userAction: BrowserErrorTaxonomyEntry['userAction'] | undefined): string | undefined {
  if (errorClass === 'stale_ref' || errorClass === 'stale_input') return 're-observe the page and use a fresh ref before acting again'
  if (errorClass === 'not_found' || errorClass === 'ambiguous' || errorClass === 'ambiguous_ref') return 're-observe, narrow the target, or choose a more specific ref/selector'
  if (errorClass === 'covered') return 'dismiss the covering overlay or choose the visible control before retrying'
  if (errorClass === 'not_enabled') return 'enable the control or choose another enabled control; do not repeat the same action unchanged'
  if (errorClass === 'not_editable') return 'choose an editable input or use click/key for non-text controls'
  if (errorClass === 'invalid_typed_value' || errorClass === 'invalid_input' || errorClass === 'invalid_target' || errorClass === 'invalid_regex') return 'correct the input arguments before retrying'
  if (errorClass === 'timeout' || errorClass === 'page_changed') return 'verify the current page or server state before retrying, especially after a mutation'
  if (errorClass === 'policy_denied') return 'ask the human/operator for the required permission or choose an allowed path'
  if (userAction === 'retry') return 'verify current state, then retry once with corrected inputs if the evidence still supports the action'
  if (userAction !== undefined) return `user action required: ${userAction}`
  return undefined
}

function withErrorClass<T extends BrowserToolError>(converted: T, source: unknown): T {
  const explicit = (source as { errorClass?: unknown } | null)?.errorClass
  const errorClass = typeof explicit === 'string' && explicit !== ''
    ? explicit
    : source instanceof Error ? inferErrorClass(source.message) : undefined
  if (errorClass !== undefined) Object.defineProperty(converted, 'errorClass', { value: errorClass, configurable: true })
  const nonRetryableInput = errorClass !== undefined && /^(?:invalid_|missing_|unknown_file_grant|stale_file_grant|too_large|policy_denied|not_editable|not_enabled|covered|ambiguous)/u.test(errorClass)
  const retryable = !nonRetryableInput && (converted.userAction === 'retry' || errorClass === 'timeout' || errorClass === 'page_changed' || errorClass === 'stale_ref' || errorClass === 'stale_input')
  Object.defineProperty(converted, 'retryable', { value: retryable, configurable: true })
  const recovery = recoveryHint(errorClass, converted.userAction)
  if (recovery !== undefined) Object.defineProperty(converted, 'recovery', { value: recovery, configurable: true })
  // DSH's tool/result contract persists only HarnessError name/code, while the model receives the
  // message. Keep the object fields for programmatic callers and also expose one bounded,
  // machine-parseable evidence suffix in the model-visible message.
  const evidence = {
    ...errorClass !== undefined ? { errorClass } : {},
    retryable,
    ...recovery !== undefined ? { recovery } : {},
  }
  if (!converted.message.includes('\nerrorEvidence=')) converted.message = `${converted.message}\nerrorEvidence=${JSON.stringify(evidence)}`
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
  if (error instanceof BrowserToolError) return withErrorClass(error, error)
  if (error instanceof BrowserError) {
    const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'BROWSER_TOOL_FAILED'
    if (browserErrorTaxonomy(code) !== undefined) return withErrorClass(new BrowserToolError(error.message, code, { cause: error }), error)
    // BrowserError uses a local fallback base when the standalone Electron child cannot
    // resolve @deepseek-ai/dsh-error. Re-wrap only that fallback in the host HarnessError
    // subclass so DSH still records tool/result error name/code.
    if (error instanceof HarnessError) return error
    return withErrorClass(new BrowserToolError(error.message, code, { cause: error }), error)
  }
  if (error instanceof HarnessError) return error
  if (signal?.aborted === true) return error
  if (error instanceof Error && error.name === 'AbortError') return error
  const message = error instanceof Error ? error.message : String(error)
  const own = (error as { code?: unknown } | null)?.code
  const code = typeof own === 'string' && own !== '' ? own : 'BROWSER_TOOL_FAILED'
  return withErrorClass(new BrowserToolError(message, code, { cause: error }), error)
}
