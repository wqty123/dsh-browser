/**
 * Pure-local credential security diagnostics. Plaintext never leaves the vault process.
 * @module dsh-browser/host/credential-audit
 */
import { createHash } from 'node:crypto'

export interface CredentialAuditInput {
  readonly id: string
  readonly origin: string
  readonly password: string
}

export interface CredentialAuditFlags {
  readonly weak: boolean
  readonly reused: boolean
  readonly insecureHttp: boolean
}

export interface CredentialAuditEntry {
  readonly id: string
  readonly flags: CredentialAuditFlags
}

export interface CredentialAuditReport {
  readonly entries: CredentialAuditEntry[]
  readonly summary: {
    readonly total: number
    readonly weak: number
    readonly reused: number
    readonly insecureHttp: number
  }
}

const COMMON_PASSWORD_PARTS = ['password', 'passw0rd', 'qwerty', 'letmein', 'welcome', 'admin', 'iloveyou', 'dragon', 'monkey']

function loopback(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

export function insecureHttpOrigin(origin: string): boolean {
  try {
    const url = new URL(origin)
    return url.protocol === 'http:' && !loopback(url.hostname)
  } catch {
    return false
  }
}

export function weakPassword(password: string): boolean {
  const lower = password.toLowerCase()
  if (password.length < 12) return true
  if (COMMON_PASSWORD_PARTS.some(part => lower.includes(part))) return true
  if (/^(?:0123|1234|abcd|qwer|asdf)/u.test(lower)) return true
  const pool = (/[a-z]/u.test(password) ? 26 : 0)
    + (/[A-Z]/u.test(password) ? 26 : 0)
    + (/[0-9]/u.test(password) ? 10 : 0)
    + (/[^a-zA-Z0-9]/u.test(password) ? 32 : 0)
  const entropy = password.length * Math.log2(Math.max(pool, 1))
  return entropy < 50
}

export function auditCredentialSecrets(entries: readonly CredentialAuditInput[]): CredentialAuditReport {
  const originsByHash = new Map<string, Set<string>>()
  for (const entry of entries) {
    const hash = createHash('sha256').update(entry.password, 'utf8').digest('hex')
    const origins = originsByHash.get(hash) ?? new Set<string>()
    origins.add(entry.origin)
    originsByHash.set(hash, origins)
  }
  const rows = entries.map(entry => {
    const hash = createHash('sha256').update(entry.password, 'utf8').digest('hex')
    const flags = {
      weak: weakPassword(entry.password),
      reused: (originsByHash.get(hash)?.size ?? 0) >= 2,
      insecureHttp: insecureHttpOrigin(entry.origin),
    }
    return { id: entry.id, flags }
  })
  return {
    entries: rows,
    summary: {
      total: rows.length,
      weak: rows.filter(row => row.flags.weak).length,
      reused: rows.filter(row => row.flags.reused).length,
      insecureHttp: rows.filter(row => row.flags.insecureHttp).length,
    },
  }
}
