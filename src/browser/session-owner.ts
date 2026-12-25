/**
 * One canonical owner identity for a browser task.
 *
 * DSH tool calls carry `agent.id` values such as `session-<uuid>`, while the Web panel's
 * sidebar hub and the session handles it mints use the bare `<uuid>`. Both the Web panel
 * provider and the tool-layer handle/ownership checks must normalize through this function;
 * comparing the raw spellings makes a live Web session look owned by somebody else.
 * @module dsh-browser/browser/session-owner
 */

/** Strip the DSH `session-` display prefix and surrounding whitespace. */
export function sessionOwnerKey(value: string | undefined): string {
  const trimmed = (value ?? '').trim()
  return trimmed.startsWith('session-') ? trimmed.slice('session-'.length) : trimmed
}

/** Whether two owner spellings identify the same task. */
export function sameSessionOwner(left: string | undefined, right: string | undefined): boolean {
  return sessionOwnerKey(left) === sessionOwnerKey(right)
}
