/**
 * Opaque credential surrogates for tool results.
 *
 * Cookie values stay in this Node process behind a random handle. The model can pass the handle
 * back for restore/revoke, but the exported transcript never contains the credential material.
 * Entries are memory-only, expire quickly, and can be revoked explicitly.
 */
import { randomUUID } from 'node:crypto'
import type { ExportedCookie } from './types.ts'

export const CREDENTIAL_SURROGATE_SCHEMA = 'dsh.browser.credential-surrogate/v1'
export const CREDENTIAL_SURROGATE_TTL_MS = 10 * 60_000

interface Entry {
  readonly cookies: readonly ExportedCookie[]
  readonly expiresAt: number
  revoked: boolean
}

export interface CredentialSurrogateExport {
  readonly schema: typeof CREDENTIAL_SURROGATE_SCHEMA
  readonly credentialHandle: string
  readonly cookieCount: number
  readonly expiresAt: string
  readonly revocable: true
}

export class CredentialSurrogateStore {
  private readonly entries = new Map<string, Entry>()
  private readonly capacity: number
  constructor(capacity = 256) {
    this.capacity = capacity
  }

  export(cookies: readonly ExportedCookie[], options: { readonly ttlMs?: number; readonly now?: number } = {}): CredentialSurrogateExport {
    const now = options.now ?? Date.now()
    const ttl = options.ttlMs ?? CREDENTIAL_SURROGATE_TTL_MS
    const handle = `dsh-credential:v1:${randomUUID()}`
    const expiresAt = now + ttl
    this.entries.set(handle, { cookies: cookies.map(cookie => ({ ...cookie })), expiresAt, revoked: false })
    this.prune(now)
    return {
      schema: CREDENTIAL_SURROGATE_SCHEMA,
      credentialHandle: handle,
      cookieCount: cookies.length,
      expiresAt: new Date(expiresAt).toISOString(),
      revocable: true,
    }
  }

  resolve(handle: string, now = Date.now()): readonly ExportedCookie[] {
    const entry = this.entries.get(handle)
    if (entry === undefined || entry.revoked || entry.expiresAt <= now) throw new Error('credential handle is unknown, revoked, or expired')
    return entry.cookies.map(cookie => ({ ...cookie }))
  }

  revoke(handle: string, now = Date.now()): boolean {
    const entry = this.entries.get(handle)
    if (entry === undefined || entry.expiresAt <= now) return false
    entry.revoked = true
    this.entries.delete(handle)
    return true
  }

  clear(): void { this.entries.clear() }

  private prune(now: number): void {
    for (const [handle, entry] of this.entries) if (entry.expiresAt <= now || entry.revoked) this.entries.delete(handle)
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.entries.delete(oldest.value)
    }
  }
}

export const credentialSurrogates = new CredentialSurrogateStore()
