import { BROWSER_PROFILE_DIR } from '../../assets/browser-policy.mjs'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GuestCookieJar, normalizeStoredCookie, storedCookieKey, type StoredCookie } from './guest-cookie-jar.ts'
import { dshHome } from './paths.ts'
import { acquireSharedFileLockSync, type SharedFileLock } from './shared-file-lock.ts'

function readCookieFile(file: string): StoredCookie[] {
  try {
    let fd: number | undefined
    try {
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      if (!fstatSync(fd).isFile()) throw new Error()
      fchmodSync(fd, 0o600)
      const data: unknown = JSON.parse(readFileSync(fd, 'utf8'))
      if (data === null || typeof data !== 'object') throw new Error()
      const record = data as Record<string, unknown>
      if (record.version !== 1 || !Array.isArray(record.cookies)) throw new Error()
      return [...keyedCookies(record.cookies.flatMap(value => {
        const cookie = normalizeStoredCookie(value)
        return cookie !== undefined && (cookie.expiresAt === undefined || cookie.expiresAt > Date.now()) ? [cookie] : []
      })).values()]
    } finally { if (fd !== undefined) closeSync(fd) }
  } catch {}
  return []
}

const heldCookieLocks = new Map<string, { readonly lock: SharedFileLock; users: number }>()

function acquireCookieLock(file: string): { release(): void } {
  let held = heldCookieLocks.get(file)
  if (held === undefined) {
    held = { lock: acquireSharedFileLockSync(file), users: 0 }
    heldCookieLocks.set(file, held)
  }
  held.users++
  let released = false
  return {
    release() {
      if (released) return
      released = true
      held.users--
      if (held.users === 0 && heldCookieLocks.get(file) === held) {
        heldCookieLocks.delete(file)
        held.lock.release()
      }
    },
  }
}

function withCookieLock<T>(file: string, operation: () => T): T {
  const held = acquireCookieLock(file)
  try {
    return operation()
  } finally {
    held.release()
  }
}

function keyedCookies(cookies: readonly StoredCookie[]): Map<string, StoredCookie> {
  const keyed = new Map<string, StoredCookie>()
  for (const cookie of cookies) {
    const normalized = normalizeStoredCookie(cookie)
    if (normalized !== undefined) {
      const key = storedCookieKey(normalized)
      keyed.delete(key)
      keyed.set(key, normalized)
    }
  }
  return keyed
}

function sameCookie(left: StoredCookie | undefined, right: StoredCookie | undefined): boolean {
  return left === right || (left !== undefined && right !== undefined && JSON.stringify(left) === JSON.stringify(right))
}

export function loadGuestCookies(directory: string): GuestCookieJar {
  const file = join(directory, 'cookies.json')
  const saved = readCookieFile(file)
  let baseline = keyedCookies(saved)
  const persist = (cookies: readonly StoredCookie[], changedKeys: readonly string[] = [], synchronizeBaseline = true): readonly StoredCookie[] | undefined => {
    try {
      return withCookieLock(file, () => {
        const disk = keyedCookies(readCookieFile(file))
        const current = keyedCookies(cookies)
        const merged = new Map(disk)
        const explicit = new Set(changedKeys)
        for (const key of new Set([...baseline.keys(), ...current.keys(), ...explicit])) {
          const before = baseline.get(key)
          const after = current.get(key)
          if (!explicit.has(key) && sameCookie(before, after)) continue
          if (after === undefined) merged.delete(key)
          else merged.set(key, after)
        }
        const mergedCookies = [...merged.values()]
        const temporary = file + '.' + randomUUID() + '.tmp'
        let fd: number | undefined
        try {
          mkdirSync(directory, { recursive: true, mode: 0o700 })
          fd = openSync(temporary, 'wx', 0o600)
          fchmodSync(fd, 0o600)
          writeFileSync(fd, JSON.stringify({ version: 1, cookies: mergedCookies }))
          fsyncSync(fd)
          closeSync(fd)
          fd = undefined
          renameSync(temporary, file)
          if (synchronizeBaseline) baseline = new Map(merged)
          return mergedCookies
        } catch {} finally {
          if (fd !== undefined) { try { closeSync(fd) } catch {} }
          try { rmSync(temporary, { force: true }) } catch { /* A failed write may leave an owner-only temporary file. */ }
        }
        return undefined
      })
    } catch {
      return undefined
    }
  }
  const jar = new GuestCookieJar(persist, saved, () => {
    const held = acquireCookieLock(file)
    return {
      cookies: readCookieFile(file),
      release: () => held.release(),
    }
  })
  persist(saved, [], false)
  return jar
}

const stores = new Map<string, GuestCookieJar>()

export function localGuestCookies(): GuestCookieJar {
  const directory = join(dshHome(), BROWSER_PROFILE_DIR, 'web-cookies')
  let store = stores.get(directory)
  if (store === undefined) {
    store = loadGuestCookies(directory)
    stores.set(directory, store)
  }
  return store
}

/**
 * Read the local jar for metadata diagnostics without creating, repairing or replacing its file.
 * An already-loaded live jar is authoritative; before first use, a throwaway jar reads the file only.
 */
export function peekLocalGuestCookies(): GuestCookieJar {
  const directory = join(dshHome(), BROWSER_PROFILE_DIR, 'web-cookies')
  const live = stores.get(directory)
  return live ?? new GuestCookieJar(undefined, readCookieFile(join(directory, 'cookies.json')))
}
