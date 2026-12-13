/**
 * Encrypted per-user credential vault.
 *
 * The vault file never contains plaintext passwords. Passwords are encrypted with a random
 * 256-bit master key. On Windows the master key is protected with DPAPI when available;
 * elsewhere the MVP uses an owner-only key file. The file-key backend is deliberately exposed
 * through diagnostics rather than being presented as an OS keychain.
 * @module dsh-browser/host/credential-vault
 */
import { BROWSER_PROFILE_DIR } from '../../assets/browser-policy.mjs'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, renameSync, constants, fchmodSync, fsyncSync, closeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import type { KeyProtectionPreference } from '../browser/settings.ts'
import { withSharedFileLock } from './shared-file-lock.ts'
import { dshHome } from './paths.ts'
import { runProcess } from './process-runner.ts'
import { auditCredentialSecrets, type CredentialAuditReport } from './credential-audit.ts'
import { generateTotp, normalizeTotpSecretInput } from './totp.ts'

export const CREDENTIAL_VAULT_SCHEMA = 'dsh.browser.credential-vault/v1'

export interface CredentialEntryMeta {
  readonly id: string
  readonly origin: string
  readonly username: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly lastUsedAt?: string
  readonly note?: string
  readonly deletedAt?: string
  readonly hasTotp?: boolean
  readonly matchKind?: 'exact' | 'related'
}

interface SecretBox {
  readonly alg: 'A256GCM'
  readonly aad?: 'origin-username-v1'
  readonly iv: string
  readonly tag: string
  readonly data: string
}

interface StoredCredentialEntry extends CredentialEntryMeta {
  readonly secret: SecretBox
  readonly totpSecret?: SecretBox
}

export type KeyEnvelope =
  | { readonly kind: 'windows-dpapi'; readonly data: string }
  | { readonly kind: 'macos-keychain'; readonly data: string }
  | { readonly kind: 'linux-secret-service'; readonly data: string }
  | { readonly kind: 'electron-safe-storage'; readonly data: string }
  | { readonly kind: 'file-key' }

interface VaultDocument {
  readonly schema: typeof CREDENTIAL_VAULT_SCHEMA
  readonly protector: KeyEnvelope
  readonly keyFingerprint?: string
  readonly entries: StoredCredentialEntry[]
}

export interface VaultProtectionInfo {
  readonly backend: KeyEnvelope['kind']
  readonly displayName: string
  readonly securityLevel: 'os-user' | 'os-login' | 'file-only'
  readonly available: true
  readonly migrationRecommended: boolean
  readonly reason?: string
  readonly file: string
  readonly keyFile?: string
  readonly warning?: string
}

function canonicalOrigin(input: string): string {
  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    throw new Error('origin must be an absolute http(s) URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('credential origins must use http or https')
  return parsed.origin.toLowerCase()
}

const MULTI_PART_PUBLIC_SUFFIXES = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au', 'co.jp', 'or.jp', 'com.cn', 'net.cn', 'org.cn', 'com.hk', 'com.tw'])

function registrableDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/u, '')
  if (host === '' || host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/u.test(host) || host.includes(':')) return host
  const parts = host.split('.').filter(Boolean)
  if (parts.length <= 2) return host
  const lastTwo = parts.slice(-2).join('.')
  const count = MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) ? 3 : 2
  return parts.slice(-count).join('.')
}

function powerShell(script: string, input: Buffer): Promise<Buffer> {
  return runProcess('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], input, {
    windowsHide: true,
    label: 'powershell',
    stderrLimit: 200,
  })
}

async function windowsDpapi(data: Buffer, protect: boolean): Promise<Buffer> {
  const method = protect ? 'Protect' : 'Unprotect'
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());',
    `$out=[System.Security.Cryptography.ProtectedData]::${method}($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);`,
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('')
  const output = await powerShell(script, Buffer.from(data.toString('base64'), 'utf8'))
  return Buffer.from(output.toString('utf8').trim(), 'base64')
}

function runSecretTool(args: readonly string[], input?: string): Promise<Buffer> {
  return runProcess('secret-tool', args, Buffer.from(input === undefined ? '' : input + '\n', 'utf8'), {
    label: 'secret-tool',
    stderrLimit: 160,
  })
}

const secretServiceArgs = (account: string) => ['service', 'dsh-browser', 'account', `credential-vault-master-key-${account}`] as const

async function linuxSecretServiceProtect(key: Buffer): Promise<Extract<KeyEnvelope, { kind: 'linux-secret-service' }>> {
  const account = randomUUID()
  await runSecretTool(['store', '--label', 'DSH Browser credential vault', ...secretServiceArgs(account)], key.toString('base64'))
  return { kind: 'linux-secret-service', data: account }
}

async function linuxSecretServiceUnprotect(envelope: KeyEnvelope): Promise<Buffer> {
  if (!('data' in envelope) || envelope.data === '') throw new Error('OS keychain backend is unavailable')
  const output = await runSecretTool(['lookup', ...secretServiceArgs(envelope.data)])
  const key = Buffer.from(output.toString('utf8').trim(), 'base64')
  if (key.length !== 32) throw new Error('credential vault key is invalid')
  return key
}

interface SafeStorageLike {
  readonly isEncryptionAvailable: () => boolean
  readonly encryptString: (value: string) => Buffer
  readonly decryptString: (value: Buffer) => string
}

function electronSafeStorage(): SafeStorageLike | undefined {
  if (process.versions.electron === undefined) return undefined
  try {
    const electron = createRequire(import.meta.url)('electron') as { safeStorage?: SafeStorageLike }
    const storage = electron.safeStorage
    return storage?.isEncryptionAvailable() === true ? storage : undefined
  } catch { return undefined }
}

function safeStorageProtect(key: Buffer): KeyEnvelope | undefined {
  const storage = electronSafeStorage()
  if (storage === undefined) return undefined
  const data = storage.encryptString(key.toString('base64')).toString('base64')
  return { kind: process.platform === 'darwin' ? 'macos-keychain' : 'electron-safe-storage', data }
}

function safeStorageUnprotect(envelope: KeyEnvelope): Buffer {
  const storage = electronSafeStorage()
  if (storage === undefined || !('data' in envelope)) throw new Error('OS keychain backend is unavailable')
  const key = Buffer.from(storage.decryptString(Buffer.from(envelope.data, 'base64')), 'base64')
  if (key.length !== 32) throw new Error('credential vault key is invalid')
  return key
}

function linkExclusive(temporary: string, target: string): boolean {
  try {
    linkSync(temporary, target)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return false
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(String(code))) throw error
  }
  try {
    copyFileSync(temporary, target, constants.COPYFILE_EXCL)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

function writeFileKey(key: Buffer, keyFile: string, overwrite = false): KeyEnvelope {
  mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
  const temporary = `${keyFile}.${process.pid}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    writeFileSync(fd, key.toString('base64'))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try { chmodSync(temporary, 0o600) } catch {}
  try {
    if (overwrite) renameSync(temporary, keyFile)
    else if (!linkExclusive(temporary, keyFile)) {
      const published = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64')
      if (published.length !== 32) throw new Error('credential vault key is invalid')
      key.fill(0)
      published.copy(key)
    }
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch {}
    throw error
  }
  try { rmSync(temporary, { force: true }) } catch {}
  return { kind: 'file-key' }
}

interface KeyProtectionDiagnostics {
  osFailure?: string
}

function protectionError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
}

async function protectWithOperatingSystem(key: Buffer, failures: string[] = []): Promise<KeyEnvelope | undefined> {
  if (process.platform === 'win32') {
    try {
      const protectedKey = await windowsDpapi(key, true)
      return { kind: 'windows-dpapi', data: protectedKey.toString('base64') }
    } catch (error) { failures.push(`Windows DPAPI: ${protectionError(error)}`); return undefined }
  }
  if (process.platform === 'linux') {
    try { return await linuxSecretServiceProtect(key) } catch (error) { failures.push(`Linux Secret Service: ${protectionError(error)}`) }
  }
  try { return await safeStorageProtect(key) } catch (error) { failures.push(`Electron safeStorage: ${protectionError(error)}`); return undefined }
}

async function protectMasterKey(key: Buffer, keyFile: string, preference: KeyProtectionPreference = 'auto', overwriteFileKey = false, diagnostics: KeyProtectionDiagnostics = {}): Promise<KeyEnvelope> {
  if (preference !== 'file-key') {
    const failures: string[] = []
    const protectedKey = await protectWithOperatingSystem(key, failures)
    if (protectedKey !== undefined) return protectedKey
    if (preference === 'os-required') throw new Error('no OS keychain backend is available for the credential vault')
    diagnostics.osFailure = failures.length === 0 ? 'no OS keychain backend is available for the credential vault' : failures.join('; ')
  }
  return writeFileKey(key, keyFile, overwriteFileKey)
}

export interface OsKeychainBackendVerification {
  readonly backend: 'windows-dpapi' | 'macos-keychain' | 'linux-secret-service' | 'electron-safe-storage'
  readonly available: boolean
  readonly detail?: string
}

export interface OsKeychainVerificationReport {
  readonly platform: NodeJS.Platform
  readonly electron?: string
  readonly available: boolean
  readonly backends: readonly OsKeychainBackendVerification[]
}

/**
 * Round-trip a random throwaway key through every OS protection backend applicable to this host.
 * The probe never uses or prints a vault secret; Linux Secret Service entries are deleted again.
 */
export async function verifyOperatingSystemKeychains(): Promise<OsKeychainVerificationReport> {
  const key = randomBytes(32)
  const backends: OsKeychainBackendVerification[] = []
  try {
    if (process.platform === 'win32') {
      try {
        const envelope = await windowsDpapi(key, true)
        const roundTrip = await windowsDpapi(envelope, false)
        backends.push({ backend: 'windows-dpapi', available: roundTrip.equals(key) })
      } catch (error) {
        backends.push({ backend: 'windows-dpapi', available: false, detail: protectionError(error) })
      }
    }
    if (process.platform === 'linux') {
      let account: string | undefined
      try {
        const envelope = await linuxSecretServiceProtect(key)
        account = envelope.data
        const roundTrip = await linuxSecretServiceUnprotect(envelope)
        backends.push({ backend: 'linux-secret-service', available: roundTrip.equals(key) })
      } catch (error) {
        backends.push({ backend: 'linux-secret-service', available: false, detail: protectionError(error) })
      } finally {
        if (account !== undefined) await runSecretTool(['clear', ...secretServiceArgs(account)]).catch(() => {})
      }
    }
    try {
      const envelope = safeStorageProtect(key)
      if (envelope === undefined) {
        backends.push({ backend: process.platform === 'darwin' ? 'macos-keychain' : 'electron-safe-storage', available: false, detail: 'Electron safeStorage is unavailable in this process' })
      } else {
        const roundTrip = safeStorageUnprotect(envelope)
        backends.push({ backend: envelope.kind as 'macos-keychain' | 'electron-safe-storage', available: roundTrip.equals(key) })
      }
    } catch (error) {
      backends.push({ backend: process.platform === 'darwin' ? 'macos-keychain' : 'electron-safe-storage', available: false, detail: protectionError(error) })
    }
  } finally {
    key.fill(0)
  }
  return {
    platform: process.platform,
    ...process.versions.electron === undefined ? {} : { electron: process.versions.electron },
    available: backends.some(entry => entry.available),
    backends,
  }
}

async function unprotectMasterKey(envelope: KeyEnvelope, keyFile: string): Promise<Buffer> {
  if (envelope.kind === 'windows-dpapi') {
    return await windowsDpapi(Buffer.from(envelope.data, 'base64'), false)
  }
  if (envelope.kind === 'linux-secret-service') return await linuxSecretServiceUnprotect(envelope)
  if (envelope.kind === 'macos-keychain' || envelope.kind === 'electron-safe-storage') return safeStorageUnprotect(envelope)
  try {
    const fd = openSync(keyFile, constants.O_RDONLY | ((constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0))
    try {
      fchmodSync(fd, 0o600)
      const key = Buffer.from(readFileSync(fd, 'utf8').trim(), 'base64')
      if (key.length !== 32) throw new Error('credential vault key is invalid')
      return key
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    throw new Error('credential vault key is unavailable', { cause: error })
  }
}

function keyFingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('base64')
}

function secretAad(origin: string, username: string): Buffer {
  return Buffer.from(`${origin}\0${username}`, 'utf8')
}

function encryptSecret(key: Buffer, password: string, origin: string, username: string): SecretBox {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(secretAad(origin, username))
  const data = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()])
  return {
    alg: 'A256GCM',
    aad: 'origin-username-v1',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  }
}

function decryptSecret(key: Buffer, secret: SecretBox, origin: string, username: string): string {
  if (secret.alg !== 'A256GCM') throw new Error('unsupported credential cipher')
  if (secret.aad !== undefined && secret.aad !== 'origin-username-v1') throw new Error('unsupported credential aad mode')
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(secret.iv, 'base64'))
  if (secret.aad === 'origin-username-v1') decipher.setAAD(secretAad(origin, username))
  decipher.setAuthTag(Buffer.from(secret.tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(secret.data, 'base64')), decipher.final()]).toString('utf8')
}

function validEntry(value: unknown): value is StoredCredentialEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Partial<StoredCredentialEntry>
  return typeof entry.id === 'string' && typeof entry.origin === 'string' && typeof entry.username === 'string'
    && typeof entry.createdAt === 'string' && typeof entry.updatedAt === 'string'
    && (entry.deletedAt === undefined || typeof entry.deletedAt === 'string')
    && typeof entry.secret === 'object' && entry.secret !== null
    && (entry.secret as SecretBox).alg === 'A256GCM'
    && (entry.totpSecret === undefined || (typeof entry.totpSecret === 'object' && entry.totpSecret !== null && (entry.totpSecret as SecretBox).alg === 'A256GCM'))
}

function dedupeEntries(entries: readonly StoredCredentialEntry[]): StoredCredentialEntry[] {
  const byAccount = new Map<string, StoredCredentialEntry>()
  for (const entry of entries) {
    const key = entry.deletedAt === undefined ? entry.origin + '\n' + entry.username + '\nactive' : entry.id + '\ndeleted'
    const existing = byAccount.get(key)
    if (existing === undefined || entry.updatedAt >= existing.updatedAt) byAccount.set(key, entry)
  }
  return [...byAccount.values()]
}

const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

function purgeExpiredTrash(entries: readonly StoredCredentialEntry[], now = Date.now()): { entries: StoredCredentialEntry[]; purged: number } {
  const kept = entries.filter(entry => entry.deletedAt === undefined || now - Date.parse(entry.deletedAt) <= TRASH_RETENTION_MS)
  return { entries: kept, purged: entries.length - kept.length }
}

function publicEntry(entry: StoredCredentialEntry): CredentialEntryMeta {
  return {
    id: entry.id,
    origin: entry.origin,
    username: entry.username,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    ...(entry.lastUsedAt === undefined ? {} : { lastUsedAt: entry.lastUsedAt }),
    ...(entry.note === undefined ? {} : { note: entry.note }),
    ...(entry.deletedAt === undefined ? {} : { deletedAt: entry.deletedAt }),
    ...(entry.totpSecret === undefined ? {} : { hasTotp: true }),
  }
}

export function credentialVaultPath(home = dshHome()): string {
  return join(home, BROWSER_PROFILE_DIR, 'credential-vault.json')
}

export function credentialVaultKeyPath(home = dshHome()): string {
  return join(home, BROWSER_PROFILE_DIR, 'credential-vault.key')
}

export interface CredentialVaultOpenOptions {
  readonly keyProtection?: KeyProtectionPreference
  readonly protectKey?: (key: Buffer, keyFile: string, preference: KeyProtectionPreference, overwriteFileKey?: boolean, diagnostics?: KeyProtectionDiagnostics) => Promise<KeyEnvelope>
  readonly unprotectKey?: (envelope: KeyEnvelope, keyFile: string) => Promise<Buffer>
}

export class CredentialVault {
  readonly #file: string
  readonly #keyFile: string
  readonly #key: Buffer
  readonly #protector: KeyEnvelope
  readonly #protectionFallbackReason?: string
  #entries: StoredCredentialEntry[]
  #keyTrusted: boolean

  private constructor(file: string, keyFile: string, key: Buffer, protector: KeyEnvelope, entries: StoredCredentialEntry[], keyTrusted = true, protectionFallbackReason?: string) {
    this.#file = file
    this.#keyFile = keyFile
    this.#key = key
    this.#protector = protector
    this.#protectionFallbackReason = protectionFallbackReason
    const trash = purgeExpiredTrash(entries)
    this.#entries = trash.entries
    this.#keyTrusted = keyTrusted
  }

  static async open(file = credentialVaultPath(), keyFile = credentialVaultKeyPath(), options: CredentialVaultOpenOptions = {}): Promise<CredentialVault> {
    const vault = await CredentialVault.openUnpurged(file, keyFile, options)
    await vault.purgeExpiredTrashOnOpen()
    return vault
  }

  private static async openUnpurged(file = credentialVaultPath(), keyFile = credentialVaultKeyPath(), options: CredentialVaultOpenOptions = {}): Promise<CredentialVault> {
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null) throw new Error('credential vault is not an object')
      const document = parsed as Partial<VaultDocument>
      if (document.schema !== CREDENTIAL_VAULT_SCHEMA || typeof document.protector !== 'object' || document.protector === null) {
        throw new Error('credential vault schema is unsupported')
      }
      const entries = Array.isArray(document.entries) ? dedupeEntries(document.entries.filter(validEntry)) : []
      const readLatestEntries = (): StoredCredentialEntry[] => {
        try {
          const latest: unknown = JSON.parse(readFileSync(file, 'utf8'))
          const latestDocument = typeof latest === 'object' && latest !== null ? latest as Partial<VaultDocument> : {}
          return Array.isArray(latestDocument.entries) ? dedupeEntries(latestDocument.entries.filter(validEntry)) : []
        } catch { return entries }
      }
      const key = await (options.unprotectKey ?? unprotectMasterKey)(document.protector, keyFile)
      const preference = options.keyProtection ?? 'auto'
      const fingerprint = keyFingerprint(key)
      if (typeof document.keyFingerprint === 'string' && document.keyFingerprint !== fingerprint) {
        throw new Error('credential vault entries cannot be decrypted with their master key')
      }
      const hasDecryptableEntry = (): boolean => entries.length === 0 || entries.some(entry => {
        try {
          decryptSecret(key, entry.secret, entry.origin, entry.username)
          return true
        } catch { return false }
      })
      const keyTrusted = document.keyFingerprint === fingerprint || hasDecryptableEntry()
      let protectionFallbackReason: string | undefined
      if (document.protector.kind === 'file-key' && preference !== 'file-key') {
        if (!keyTrusted) return new CredentialVault(file, keyFile, key, document.protector, entries, false)
        const diagnostics: KeyProtectionDiagnostics = {}
        const protectKey = options.protectKey ?? protectMasterKey
        const upgraded = await protectKey(key, keyFile, preference, false, diagnostics)
        if (upgraded.kind !== 'file-key') {
          return await withSharedFileLock(file, () => {
            const migrated = new CredentialVault(file, keyFile, key, upgraded, readLatestEntries())
            migrated.save(upgraded)
            try { rmSync(keyFile, { force: true }) } catch { /* The durable envelope is already committed. */ }
            return migrated
          })
        }
        protectionFallbackReason = diagnostics.osFailure
      }
      if (document.protector.kind !== 'file-key' && preference === 'file-key') {
        const originalProtector = document.protector as KeyEnvelope
        if (!keyTrusted) return new CredentialVault(file, keyFile, key, originalProtector, entries, false)
        const protectKey = options.protectKey ?? ((candidate, path, choice) => protectMasterKey(candidate, path, choice, true))
        return await withSharedFileLock(file, async () => {
          const downgraded = await protectKey(key, keyFile, preference)
          if (downgraded.kind !== 'file-key') return new CredentialVault(file, keyFile, key, originalProtector, entries, keyTrusted)
          const migrated = new CredentialVault(file, keyFile, key, downgraded, readLatestEntries())
          migrated.save(downgraded)
          return migrated
        })
      }
      return new CredentialVault(file, keyFile, key, document.protector, entries, keyTrusted, protectionFallbackReason)
    }

    let key = randomBytes(32)
    if (existsSync(keyFile)) {
      try {
        const existing = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64')
        if (existing.length === 32) key = existing
      } catch { /* A damaged fallback key is replaced below with a fresh owner-only key. */ }
    }
    const diagnostics: KeyProtectionDiagnostics = {}
    const protectKey = options.protectKey ?? protectMasterKey
    const protector = await protectKey(key, keyFile, options.keyProtection ?? 'auto', false, diagnostics)
    const vault = new CredentialVault(file, keyFile, key, protector, [], true, protector.kind === 'file-key' ? diagnostics.osFailure : undefined)
    try {
      vault.save(protector, true)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return await CredentialVault.open(file, keyFile, options)
      throw error
    }
    if (protector.kind !== 'file-key') try { rmSync(keyFile, { force: true }) } catch { /* The durable envelope is already committed. */ }
    return vault
  }

  protection(): VaultProtectionInfo {
    const protector = this.currentProtector()
    const descriptions = {
      'windows-dpapi': ['Windows DPAPI', 'os-user'],
      'macos-keychain': ['macOS Keychain', 'os-login'],
      'linux-secret-service': ['Linux Secret Service', 'os-login'],
      'electron-safe-storage': ['Electron safeStorage', 'os-login'],
      'file-key': ['Owner-only key file', 'file-only'],
    } as const
    // A vault written by a newer version (or hand-edited) can name a kind this build does not
    // know; rendering diagnostics must not crash on it.
    const [displayName, securityLevel] = (descriptions as Record<string, readonly [string, 'os-user' | 'os-login' | 'file-only']>)[protector.kind]
      ?? ([String(protector.kind), 'file-only'] as const)
    return {
      backend: protector.kind,
      displayName,
      securityLevel,
      available: true,
      migrationRecommended: protector.kind === 'file-key',
      ...(protector.kind === 'file-key' && this.#protectionFallbackReason !== undefined ? { reason: this.#protectionFallbackReason } : {}),
      file: this.#file,
      ...(protector.kind === 'file-key' ? {
        keyFile: this.#keyFile,
        warning: 'Passwords are encrypted, but the master key is an owner-only file rather than an OS keychain item.',
      } : {}),
    }
  }

  private reload(): void {
    if (!existsSync(this.#file)) {
      this.#entries = []
      return
    }
    const parsed: unknown = JSON.parse(readFileSync(this.#file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) throw new Error('credential vault is not an object')
    const document = parsed as Partial<VaultDocument>
    if (document.schema !== CREDENTIAL_VAULT_SCHEMA) throw new Error('credential vault schema is unsupported')
    if (!Array.isArray(document.entries)) throw new Error('credential vault entries are invalid')
    this.#entries = purgeExpiredTrash(dedupeEntries(document.entries.filter(validEntry))).entries
  }

  private commit(entries: StoredCredentialEntry[]): void {
    const previous = this.#entries
    this.#entries = purgeExpiredTrash(entries).entries
    try {
      this.save()
    } catch (error) {
      this.#entries = previous
      throw error
    }
  }

  list(originInput?: string, options: { includeDeleted?: boolean } = {}): CredentialEntryMeta[] {
    this.reload()
    const origin = originInput === undefined || originInput === '' ? undefined : canonicalOrigin(originInput)
    return this.#entries
      .filter(entry => (options.includeDeleted === true || entry.deletedAt === undefined) && (origin === undefined || entry.origin === origin))
      .map(publicEntry)
      .sort((a, b) => a.origin.localeCompare(b.origin) || a.username.localeCompare(b.username))
  }

  listRelated(originInput: string): CredentialEntryMeta[] {
    this.reload()
    const origin = canonicalOrigin(originInput)
    const url = new URL(origin)
    const domain = registrableDomain(url.hostname)
    const exact = this.#entries.filter(entry => entry.deletedAt === undefined && entry.origin === origin)
    const related = this.#entries.filter(entry => {
      if (entry.deletedAt !== undefined || entry.origin === origin) return false
      try {
        const candidate = new URL(entry.origin)
        return candidate.protocol === url.protocol && registrableDomain(candidate.hostname) === domain
      } catch { return false }
    })
    const row = (entry: StoredCredentialEntry, matchKind: 'exact' | 'related') => ({ ...publicEntry(entry), matchKind })
    return [...exact.map(entry => row(entry, 'exact')), ...related.map(entry => row(entry, 'related'))]
      .sort((a, b) => (a.matchKind === b.matchKind ? a.origin.localeCompare(b.origin) || a.username.localeCompare(b.username) : a.matchKind === 'exact' ? -1 : 1))
  }

  private assertKeyCanProtectNewEntries(): void {
    if (!this.#keyTrusted && this.#entries.some(entry => entry.deletedAt === undefined)) throw new Error('credential vault master key cannot be verified; remove damaged entries before saving new credentials')
  }

  async add(input: { origin: string; username: string; password: string; note?: string; totpSecret?: string }): Promise<CredentialEntryMeta> {
    return await withSharedFileLock(this.#file, () => {
      this.reload()
      this.assertKeyCanProtectNewEntries()
      const origin = canonicalOrigin(input.origin)
      const username = String(input.username ?? '').trim()
      if (username === '') throw new Error('username is required')
      if (typeof input.password !== 'string' || input.password === '') throw new Error('password is required')
      const now = new Date().toISOString()
      const previous = this.#entries.find(existing => existing.deletedAt === undefined && existing.origin === origin && existing.username === username)
      const note = input.note === undefined ? previous?.note : input.note.trim().slice(0, 300)
      const totpSecret = input.totpSecret === undefined || input.totpSecret.trim() === '' ? undefined : normalizeTotpSecretInput(input.totpSecret)
      const storedTotpSecret = input.totpSecret === undefined && totpSecret === undefined
        ? previous?.totpSecret
        : totpSecret === undefined
          ? undefined
          : encryptSecret(this.#key, totpSecret, origin, username)
      const entry: StoredCredentialEntry = {
        id: randomUUID(),
        origin,
        username,
        createdAt: now,
        updatedAt: now,
        ...(note === undefined || note === '' ? {} : { note }),
        secret: encryptSecret(this.#key, input.password, origin, username),
        ...(storedTotpSecret === undefined ? {} : { totpSecret: storedTotpSecret }),
      }
      this.commit([...this.#entries.filter(existing => existing.deletedAt !== undefined || existing.origin !== origin || existing.username !== username), entry])
      this.#keyTrusted = true
      return publicEntry(entry)
    })
  }

  async update(id: string, input: { username?: string; password?: string; note?: string; totpSecret?: string }): Promise<CredentialEntryMeta> {
    return await withSharedFileLock(this.#file, () => {
      this.reload()
      this.assertKeyCanProtectNewEntries()
      const index = this.#entries.findIndex(entry => entry.id === id)
      if (index < 0 || this.#entries[index].deletedAt !== undefined) throw new Error('credential not found')
      const current = this.#entries[index]
      const nextUsername = input.username === undefined ? current.username : String(input.username).trim()
      if (nextUsername === '') throw new Error('username is required')
      if (this.#entries.some((entry, position) => position !== index && entry.deletedAt === undefined && entry.origin === current.origin && entry.username === nextUsername)) {
        throw new Error('a credential already exists for this origin and username')
      }
      const nextSecret = input.password !== undefined && input.password !== ''
        ? encryptSecret(this.#key, input.password, current.origin, nextUsername)
        : nextUsername !== current.username
          ? encryptSecret(this.#key, decryptSecret(this.#key, current.secret, current.origin, current.username), current.origin, nextUsername)
          : current.secret
      const nextTotpSecret = input.totpSecret === undefined
        ? nextUsername !== current.username && current.totpSecret !== undefined
          ? encryptSecret(this.#key, decryptSecret(this.#key, current.totpSecret, current.origin, current.username), current.origin, nextUsername)
          : current.totpSecret
        : input.totpSecret.trim() === ''
          ? undefined
          : encryptSecret(this.#key, normalizeTotpSecretInput(input.totpSecret), current.origin, nextUsername)
      const next: StoredCredentialEntry = {
        ...current,
        username: nextUsername,
        updatedAt: new Date().toISOString(),
        ...(input.note === undefined ? {} : input.note.trim() === '' ? {} : { note: input.note.trim().slice(0, 300) }),
        secret: nextSecret,
        ...(nextTotpSecret === undefined ? {} : { totpSecret: nextTotpSecret }),
      }
      if (nextTotpSecret === undefined) delete (next as { totpSecret?: SecretBox }).totpSecret
      if (input.note !== undefined && input.note.trim() === '') delete (next as { note?: string }).note
      this.commit(this.#entries.map((entry, position) => position === index ? next : entry))
      return publicEntry(next)
    })
  }

  async remove(id: string): Promise<boolean> {
    return await withSharedFileLock(this.#file, () => {
      this.reload()
      const index = this.#entries.findIndex(entry => entry.id === id && entry.deletedAt === undefined)
      if (index < 0) return false
      const deleted: StoredCredentialEntry = { ...this.#entries[index], deletedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
      this.commit(this.#entries.map((entry, position) => position === index ? deleted : entry))
      return true
    })
  }

  async restore(id: string): Promise<boolean> {
    return await withSharedFileLock(this.#file, () => {
      this.reload()
      const index = this.#entries.findIndex(entry => entry.id === id && entry.deletedAt !== undefined)
      if (index < 0) return false
      const current = this.#entries[index]
      if (this.#entries.some((entry, position) => position !== index && entry.deletedAt === undefined && entry.origin === current.origin && entry.username === current.username)) {
        throw new Error('a credential already exists for this origin and username')
      }
      const restored: StoredCredentialEntry = { ...current, updatedAt: new Date().toISOString() }
      delete (restored as { deletedAt?: string }).deletedAt
      this.commit(this.#entries.map((entry, position) => position === index ? restored : entry))
      return true
    })
  }

  async purge(id: string): Promise<boolean> {
    return await withSharedFileLock(this.#file, () => {
      this.reload()
      const before = this.#entries.length
      const entries = this.#entries.filter(entry => entry.id !== id || entry.deletedAt === undefined)
      if (entries.length !== before) this.commit(entries)
      return entries.length !== before
    })
  }

  async use(id: string, originInput: string): Promise<{ id: string; origin: string; username: string; password: string }> {
    return await withSharedFileLock(this.#file, () => {
      this.reload()
      const origin = canonicalOrigin(originInput)
      const index = this.#entries.findIndex(entry => entry.id === id)
      if (index < 0 || this.#entries[index].deletedAt !== undefined) throw new Error('credential not found')
      const entry = this.#entries[index]
      if (entry.origin !== origin) throw new Error('credential origin does not match the current page')
      const password = decryptSecret(this.#key, entry.secret, entry.origin, entry.username)
      const used: StoredCredentialEntry = { ...entry, lastUsedAt: new Date().toISOString() }
      this.#entries = this.#entries.map((candidate, position) => position === index ? used : candidate)
      try { this.save() } catch { /* A filled credential is already in use; the timestamp is non-critical. */ }
      return { id: entry.id, origin, username: entry.username, password }
    })
  }

  async totp(id: string, timestamp = Date.now()): Promise<{ code: string; remainingSeconds: number; period: number }> {
    return await withSharedFileLock(this.#file, () => {
      this.reload()
      const entry = this.#entries.find(candidate => candidate.id === id && candidate.deletedAt === undefined)
      if (entry === undefined) throw new Error('credential not found')
      if (entry.totpSecret === undefined) throw new Error('credential has no TOTP secret')
      return generateTotp(decryptSecret(this.#key, entry.totpSecret, entry.origin, entry.username), timestamp)
    })
  }

  async audit(): Promise<CredentialAuditReport> {
    return await withSharedFileLock(this.#file, () => {
      this.reload()
      const rows = this.#entries
        .filter(entry => entry.deletedAt === undefined)
        .map(entry => ({
          id: entry.id,
          origin: entry.origin,
          password: decryptSecret(this.#key, entry.secret, entry.origin, entry.username),
        }))
      return auditCredentialSecrets(rows)
    })
  }

  async purgeExpiredTrashOnOpen(): Promise<void> {
    if (!existsSync(this.#file)) return
    await withSharedFileLock(this.#file, () => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.#file, 'utf8'))
        const document = typeof parsed === 'object' && parsed !== null ? parsed as Partial<VaultDocument> : {}
        if (!Array.isArray(document.entries)) return
        const latest = dedupeEntries(document.entries.filter(validEntry))
        const trash = purgeExpiredTrash(latest)
        if (trash.purged === 0) return
        this.#entries = trash.entries
        this.save()
      } catch { /* A concurrent writer or damaged vault is handled by the next normal mutation. */ }
    })
  }

  private currentProtector(): KeyEnvelope {
    try {
      if (!existsSync(this.#file)) return this.#protector
      const parsed: unknown = JSON.parse(readFileSync(this.#file, 'utf8'))
      const document = typeof parsed === 'object' && parsed !== null ? parsed as Partial<VaultDocument> : undefined
      return typeof document?.protector === 'object' && document.protector !== null ? document.protector : this.#protector
    } catch { return this.#protector }
  }

  private save(protector = this.currentProtector(), exclusive = false): void {
    mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 })
    const document: VaultDocument = {
      schema: CREDENTIAL_VAULT_SCHEMA,
      protector,
      ...(this.#keyTrusted || this.#entries.length === 0 ? { keyFingerprint: keyFingerprint(this.#key) } : {}),
      entries: this.#entries,
    }
    const temporary = `${this.#file}.${process.pid}.${randomUUID()}.tmp`
    try {
      const fd = openSync(temporary, 'wx', 0o600)
      try {
        writeFileSync(fd, JSON.stringify(document, null, 2))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      try { chmodSync(temporary, 0o600) } catch {}
      if (exclusive) {
        if (!linkExclusive(temporary, this.#file)) {
          const existsError = new Error('credential vault already exists') as NodeJS.ErrnoException
          existsError.code = 'EEXIST'
          throw existsError
        }
      } else renameSync(temporary, this.#file)
      invalidateVaultWrite(this.#file, this.#keyFile)
    } catch (error) {
      try { rmSync(temporary, { force: true }) } catch {}
      throw error
    }
  }
}

interface CachedVault {
  readonly keyProtection: KeyProtectionPreference
  readonly fileStamp: string
  readonly keyFileStamp: string
  readonly backend?: KeyEnvelope['kind']
  readonly vault: Promise<CredentialVault>
}

function fileStamp(path: string): string {
  try {
    const stat = statSync(path)
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return 'missing'
  }
}

function invalidateVaultWrite(file: string, keyFile: string): void {
  vaults.delete(`${file}\n${keyFile}`)
}

const vaults = new Map<string, CachedVault>()
const vaultOpenChains = new Map<string, Promise<void>>()

function serializeVaultOpen(key: string, vault: Promise<CredentialVault>): void {
  const chain = vault.then(() => undefined, () => undefined)
  vaultOpenChains.set(key, chain)
  void chain.then(() => {
    if (vaultOpenChains.get(key) === chain) vaultOpenChains.delete(key)
  })
}

export function openCredentialVault(file = credentialVaultPath(), keyFile = credentialVaultKeyPath(), options: CredentialVaultOpenOptions = {}): Promise<CredentialVault> {
  const merged = { keyProtection: 'auto' as const, ...options }
  const hasCustomHooks = Object.keys(options).some(name => name !== 'keyProtection')
  const key = `${file}\n${keyFile}`
  const currentFileStamp = fileStamp(file)
  const currentKeyFileStamp = fileStamp(keyFile)
  const cached = vaults.get(key)
  if (!hasCustomHooks && cached !== undefined
    && cached.keyProtection === merged.keyProtection
    && (cached.backend !== 'file-key' || merged.keyProtection === 'file-key')
    && cached.fileStamp === currentFileStamp
    && cached.keyFileStamp === currentKeyFileStamp) {
    return cached.vault.then(async vault => {
      await vault.purgeExpiredTrashOnOpen()
      return vault
    })
  }
  const previous = vaultOpenChains.get(key) ?? Promise.resolve()
  const vault = previous.then(() => CredentialVault.open(file, keyFile, merged))
  serializeVaultOpen(key, vault)
  const entry: CachedVault = {
    keyProtection: merged.keyProtection,
    fileStamp: currentFileStamp,
    keyFileStamp: currentKeyFileStamp,
    vault,
  }
  if (!hasCustomHooks) {
    vaults.set(key, entry)
    void vault.then(
      opened => {
        if (vaults.get(key) === entry) {
          vaults.set(key, {
            keyProtection: merged.keyProtection,
            fileStamp: fileStamp(file),
            keyFileStamp: fileStamp(keyFile),
            backend: opened.protection().backend,
            vault,
          })
        }
      },
      () => {
        if (vaults.get(key) === entry) vaults.delete(key)
      },
    )
  } else {
    vaults.delete(key)
  }
  return vault
}
