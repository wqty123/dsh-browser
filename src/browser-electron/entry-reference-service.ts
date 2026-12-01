import type { Context } from '@deepseek-ai/cordis'
import type { BrowserRuntime } from '../browser/runtime.ts'
import { createReferenceService, type BrowserReferenceService } from '../browser-reference/service.ts'
import { resolveSessionHandle, sessionWireId } from '../browser/handles.ts'
import { DesktopBridgeViewHost } from './desktop-bridge-host.ts'

// One service for the panel's routes; the tool layer builds its own over the same store file.
export function createPanelReferenceService(ctx: Context & { browser: BrowserRuntime }): BrowserReferenceService {
  return createReferenceService(ctx.browser, {
  sourceReady: async owner => { (await DesktopBridgeViewHost.discover(`session-${owner}`))?.dispose() },
  sourceSession: (owner, pageId) => ctx.browser.bindPanelPage(`session-${owner}`, pageId),
  // A visible-region snapshot is a read: the clipped CDP path never presents
  // the conversation, raises a window or moves the pointer.
  visibleCapture: async (sessionId, clip, signal) => {
    const shot = await ctx.browser.screenshot(sessionWireId(resolveSessionHandle(sessionId)), { clip, format: 'png' }, signal)
    return { dataUrl: shot.dataUrl, mime: 'image/png' }
  },
})
}
