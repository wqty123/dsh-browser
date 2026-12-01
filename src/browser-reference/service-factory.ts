import { writeFileSync } from 'node:fs'
import { fetchGuestResource } from '../browser-electron/guest-route.ts'
import { webReferenceSources } from './web-sources.ts'
import { ReferenceStore } from './store.ts'
import type { VisibleClip, VisibleCaptureResult } from './visible.ts'
import { BrowserReferenceService } from './service.ts'
import type { BrowserReferenceServiceOptions, BrowserRuntimeLike } from './service-contracts.ts'

export function createReferenceService(
  browser: BrowserRuntimeLike,
  options: BrowserReferenceServiceOptions & {
    readonly store?: ReferenceStore
    /** Optional: a read-only clipped screenshot for masked visible snapshots. */
    readonly visibleCapture?: (sessionId: string, clip: VisibleClip, signal?: AbortSignal) => Promise<VisibleCaptureResult>
  } = {},
): BrowserReferenceService {
  const { store, visibleCapture, ...rest } = options
  return new BrowserReferenceService({
    evaluate: async (sessionId, request, signal) => {
      const result = await browser.execute(sessionId, {
        script: request.script,
        trustedInternal: true,
        ...request.args !== undefined ? { args: request.args } : {},
        ...request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {},
      }, signal)
      if (!result.ok) throw new Error(result.exception)
      return result.value
    },
    exists: sessionId => browser.exists(sessionId),
    download: async (sessionId, url, savePath, signal) => {
      await browser.download(sessionId, { url, savePath }, signal)
    },
    fetchWebImage: async (url, savePath, web, signal) => {
      writeFileSync(savePath, await fetchGuestResource(url, { ...web, maxBytes: rest.maxImageBytes ?? 20 * 1024 * 1024, ...signal === undefined ? {} : { signal } }))
    },
    ...visibleCapture !== undefined ? { captureVisible: visibleCapture } : {},
  }, store ?? new ReferenceStore(), { webSources: webReferenceSources(browser), ...rest })
}
