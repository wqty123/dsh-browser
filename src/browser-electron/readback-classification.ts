/**
 * Readback mismatch classification, shared between the in-page fill/set-value scripts (as embedded
 * source) and the Node-side type readback path.
 *
 * A readback mismatch is not one fact. Characters missing in order mean the page filtered or
 * truncated the input (a maxlength, a mask, a sanitizer); the same characters in a different
 * order mean keystrokes landed out of order — typically focus theft or a race with page script —
 * and anything else is a plain mismatch. The first two must read differently to the model because
 * the recovery differs: a filtered value is a contract with the page, while reordered input means
 * retyping blind can double-submit a one-time code.
 * @module dsh-browser/browser-electron/readback-classification
 */

/** True when every character of `short` appears in `long` in order (not necessarily contiguously). */
function isSubsequence(short: string, long: string): boolean {
  let cursor = 0
  for (const char of long) {
    if (char === short[cursor]) cursor += 1
    if (cursor >= short.length) return true
  }
  return short.length === 0
}

function sortedChars(value: string): string {
  return [...value].sort().join('')
}

/**
 * Classify why a non-sensitive readback does not match the requested value.
 * Returns undefined when the values match or there is nothing to compare.
 */
export function classifyReadbackMismatch(wanted: string, actual: string): 'filtered_or_truncated' | 'reordered' | 'mismatch' | undefined {
  if (actual === wanted) return undefined
  if (actual.length < wanted.length && isSubsequence(actual, wanted)) return 'filtered_or_truncated'
  if (actual.length === wanted.length && sortedChars(actual) === sortedChars(wanted)) return 'reordered'
  return 'mismatch'
}

/** In-page twin of classifyReadbackMismatch/isSubsequence, embedded into the fill/set-value scripts. */
export const READBACK_CLASSIFICATION_SOURCE = `
const __dshIsSubsequence = (short, long) => {
  let cursor = 0
  for (const char of long) {
    if (char === short[cursor]) cursor += 1
    if (cursor >= short.length) return true
  }
  return short.length === 0
}
const __dshClassifyReadback = (wanted, actual) => {
  if (actual === wanted) return undefined
  if (actual.length < wanted.length && __dshIsSubsequence(actual, wanted)) return 'filtered_or_truncated'
  if (actual.length === wanted.length && [...actual].sort().join('') === [...wanted].sort().join('')) return 'reordered'
  return 'mismatch'
}
`

/**
 * In-page guard for multi-box one-time-code inputs: a single-character box inside a group of
 * single-character boxes must not receive a multi-character value, because the extra characters
 * are silently truncated or misfiled and a blind retry can burn the one-time code.
 */
export const OTP_GUARD_SOURCE = `
const __dshOtpMultiBox = (el, length) => {
  if (length <= 1) return false
  if (el.maxLength !== 1) return false
  const scope = el.form || el.closest('form') || el.parentElement
  if (!scope || typeof scope.querySelectorAll !== 'function') return false
  const boxes = [...scope.querySelectorAll('input[maxlength="1"]')]
  return boxes.length >= 2 && boxes.includes(el)
}
`

/** In-page commit-event dispatch: blur/focusout after input/change, before the readback. */
export const COMMIT_EVENTS_SOURCE = `
const __dshCommitEvents = (el) => {
  // Frameworks that sync internal state or unlock their submit control on blur never see a
  // commit from input/change alone: the field reads filled while the form still refuses.
  // blur does not bubble, so listeners on ancestors need the focusout twin; both are synthetic
  // notifications only — no focus is stolen or moved.
  try { el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) } catch (error) { el.dispatchEvent(new Event('focusout', { bubbles: true })) }
  try { el.dispatchEvent(new FocusEvent('blur')) } catch (error) { el.dispatchEvent(new Event('blur')) }
}
`
