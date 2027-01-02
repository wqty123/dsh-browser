import type { BrowserSettings } from '../browser/settings.ts'
import { isDirectLoopback, type BrowserHttpHandler } from '../host/authenticated-route.ts'
import { sameOrigin } from '../host/origin-admission.ts'
import { replyJson } from '../host/json-reply.ts'
import { dshHome } from '../host/paths.ts'
import { lstat, opendir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { BROWSER_PROFILE_DIR } from '../../assets/browser-policy.mjs'
import { acquireProfileLease } from './profile-lease.ts'

const caches = ['Cache', 'Code Cache', 'GPUCache']

async function stat(path: string) {
  try { return await lstat(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function directory(path: string) {
  const info = await stat(path)
  if (!info) return false
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe profile directory')
  return true
}

/** Count regular file sizes without following profile links or creating a profile. */
async function measure(path: string, depth = 0): Promise<number> {
  if (depth > 96) throw new Error('Profile directory too deep')
  let bytes = 0
  for await (const entry of await opendir(path)) {
    if (depth === 0 && entry.name === ".dsh-browser-lease.json") continue
    const child = join(path, entry.name)
    const info = await stat(child)
    if (info?.isFile()) bytes += info.size
    if (info?.isDirectory()) bytes += await measure(child, depth + 1)
  }
  return bytes
}

/** Only the default Chromium profile inside the selected DSH data directory is eligible. */
export async function profileStorage(home: string, channel: 'edge' | 'chrome', clear: boolean) {
  if (channel !== 'edge' && channel !== 'chrome') throw new Error('Unsupported browser')
  const root = join(home, BROWSER_PROFILE_DIR)
  const profile = join(root, channel + '-profile')
  const primary = join(profile, 'Default')
  if (!await directory(root) || !await directory(profile)) return { total: 0, cache: 0 }
  const lease = clear ? await acquireProfileLease(profile) : undefined
  try {
    if (clear) {
      for (const marker of ['SingletonLock', 'SingletonSocket', 'lockfile']) {
        if (await stat(join(profile, marker))) throw new Error('Browser may be running')
      }
    }
    let cache = 0
    if (await directory(primary)) {
      const targets = []
      for (const name of caches) {
        const target = join(primary, name)
        if (await directory(target)) targets.push(target)
      }
      for (const target of targets) {
        if (clear) await rm(target, { recursive: true, force: true })
        else cache += await measure(target)
      }
    }
    return { total: await measure(profile), cache }
  } finally { await lease?.release() }
}

export function profileStorageHandler(getSettings: () => BrowserSettings): BrowserHttpHandler {
  return async (request, response) => {
    const clear = request.method === 'POST'
    if (!clear && request.method !== 'GET') return replyJson(response, 405, { ok: false })
    if (!isDirectLoopback(request) || !sameOrigin(request, clear)) return replyJson(response, 403, { ok: false })
    const { browser, cookies } = getSettings()
    const channel = browser.channel
    if ((channel !== 'edge' && channel !== 'chrome') || request.headers['x-dsh-profile'] !== channel
      || browser.systemProfile !== 'plugin' || !cookies.persist) return replyJson(response, 409, { ok: false })
    try {
      const usage = await profileStorage(dshHome(), channel, clear)
      replyJson(response, 200, { ok: true, ...usage })
    } catch { replyJson(response, 409, { ok: false }) }
  }
}
