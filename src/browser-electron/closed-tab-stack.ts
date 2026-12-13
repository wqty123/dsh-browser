/** Bounded per-window stack of recently closed tab URLs. */

export const CLOSED_TAB_LIMIT = 10

/** Record a closeable URL, newest first; blanks and malformed input are not restorable. */
export function pushClosedTab(stack: readonly string[], url: unknown, limit = CLOSED_TAB_LIMIT): string[] {
  if (typeof url !== 'string') return [...stack]
  const trimmed = url.trim()
  if (trimmed === '' || trimmed === 'about:blank') return [...stack]
  const next = [trimmed, ...stack.filter(item => item !== trimmed)]
  return next.slice(0, Math.max(0, limit))
}

/** Pop the newest restorable URL. */
export function popClosedTab(stack: readonly string[]): { url: string | undefined; stack: string[] } {
  return { url: stack[0], stack: stack.slice(1) }
}
