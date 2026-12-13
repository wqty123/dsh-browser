/**
 * Two-step login pairing memory. Step-1 username submissions are remembered per origin
 * for five minutes so a step-2 password-only submission pairs into a complete candidate.
 * Memory-only, never persisted, never exposed to tools.
 */
const PAIRING_TTL_MS = 5 * 60_000

interface UsernameRecord {
  readonly username: string
  readonly at: number
}

const remembered = new Map<string, UsernameRecord>()

function key(owner: string, origin: string): string {
  return JSON.stringify([owner, origin])
}

export function rememberSubmittedUsername(owner: string, origin: string, username: string, now = Date.now()): void {
  const trimmed = username.trim()
  if (owner === '' || origin === '' || trimmed === '' || trimmed.length > 512) return
  remembered.set(key(owner, origin), { username: trimmed, at: now })
  for (const [entryKey, record] of remembered) {
    if (record.at + PAIRING_TTL_MS <= now) remembered.delete(entryKey)
  }
}

export function recalledUsername(owner: string, origin: string, now = Date.now()): string | undefined {
  const record = remembered.get(key(owner, origin))
  if (record === undefined) return undefined
  if (record.at + PAIRING_TTL_MS <= now) {
    remembered.delete(key(owner, origin))
    return undefined
  }
  return record.username
}

/** Test hook: drop every remembered username. */
export function clearPairingMemory(): void {
  remembered.clear()
}
