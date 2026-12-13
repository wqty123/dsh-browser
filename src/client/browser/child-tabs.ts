import type { BrowserChildTabRequest, BrowserChildTabResult } from '../../types.ts'
import { parseBrowserAddress } from './url.ts'

/** Normalize a popup/child-tab URL under the same admission rules used for dispatch. */
export function childTabTargetUrl(request: BrowserChildTabRequest, applicationOrigin: string): string | undefined {
  if (typeof request.url !== 'string' || !/^https?:\/\//iu.test(request.url)) return undefined
  const parsed = parseBrowserAddress(request.url, applicationOrigin)
  return parsed.ok && ['http', 'https'].includes(parsed.target.kind) ? parsed.target.url : undefined
}

export function dispatchChildTab(request: BrowserChildTabRequest, applicationOrigin: string,
  open: (url: string) => void, alive = true): BrowserChildTabResult {
  if (!alive) return { status: 'unsupported', code: 'guest-disposed' }
  if (request.mode !== 'url-only') return { status: 'unsupported', code: 'BROWSER_NATIVE_CHILD_UNAVAILABLE' }
  const url = childTabTargetUrl(request, applicationOrigin)
  if (url === undefined) return { status: 'unsupported', code: 'invalid-child-url' }
  try { open(url) }
  catch { return { status: 'unsupported', code: 'sidebar-tab-dispatch-failed' } }
  return { status: 'url-only-dispatched' }
}
