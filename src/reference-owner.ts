import { sessionOwnerKey } from './browser/session-owner.ts'

/** Canonical reference owner; browser session / view identities are separate. */
export function referenceOwnerKey(sessionId: string): string {
  return sessionOwnerKey(sessionId)
}
