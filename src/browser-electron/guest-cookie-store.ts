import { BROWSER_PROFILE_DIR } from '../../assets/browser-policy.mjs'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GuestCookieJar, normalizeStoredCookie, type StoredCookie } from './guest-cookie-jar.ts'
import { dshHome } from './paths.ts'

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
      return record.cookies.flatMap(value => {
        const cookie = normalizeStoredCookie(value)
        return cookie !== undefined && (cookie.expiresAt === undefined || cookie.expiresAt > Date.now()) ? [cookie] : []
      })
    } finally { if (fd !== undefined) closeSync(fd) }
  } catch {}
  return []
}

export function loadGuestCookies(directory: string): GuestCookieJar {
  const file = join(directory, 'cookies.json')
  const saved = readCookieFile(file)
  const persist = (cookies: readonly StoredCookie[]) => {
    const temporary = file + '.' + randomUUID() + '.tmp'
    let fd: number | undefined
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      fd = openSync(temporary, 'wx', 0o600)
      fchmodSync(fd, 0o600)
      writeFileSync(fd, JSON.stringify({ version: 1, cookies }))
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(temporary, file)
    } catch {} finally {
      if (fd !== undefined) { try { closeSync(fd) } catch {} }
      try { rmSync(temporary, { force: true }) } catch { /* A failed write may leave an owner-only temporary file. */ }
    }
  }
  const jar = new GuestCookieJar(persist, saved)
  persist(saved)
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
