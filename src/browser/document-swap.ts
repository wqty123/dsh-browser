/**
 * Document-swap races from the Web sidebar guest.
 *
 * A navigation replaces the guest document while a read is in flight. The old reply is no
 * longer valid identity-wise, and a command that started between documents is refused before
 * it is sent. Both are transient: the replacement document can answer the read again.
 * @module dsh-browser/browser/document-swap
 */

const SWAP_MESSAGES = [
  /source iframe document is not ready/u,
  /GUEST_REFERENCE_IDENTITY_MISMATCH/u,
  /source iframe acknowledgement belongs to another document/u,
  /GUEST_DOCUMENT_IDENTITY_UNAVAILABLE/u,
  /source iframe document changed/u,
]

/** Whether an error is a transient identity race while the Web sidebar swaps documents. */
export function isDocumentSwapRace(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return SWAP_MESSAGES.some(pattern => pattern.test(message))
}
