import { useEffect, useRef } from 'react'
import { handleAutofillMessage } from './autofill-controller.ts'

const WEBVIEW_AUTOFILL_EVENT = 'dsh.browser.webview-autofill'
const WEBVIEW_AUTOFILL_FLUSH = 'dsh-browser-webview-autofill-flush'
const WEBVIEW_AUTOFILL_OUTBOX = '__dshBrowserWebviewAutofillOutbox'
const WEBVIEW_AUTOFILL_PAGES = '__dshBrowserWebviewAutofillPages'

interface WebviewAutofillDetail {
  readonly guestId?: unknown
  readonly token?: unknown
  readonly url?: unknown
  readonly message?: unknown
}

/**
 * Webview guests cannot expose the nativeViews command surface on DSH Tauri: the
 * host browser API only acquires electron-rs `<webview>` guests and carries no
 * per-guest command channel. The desktop bridge therefore forwards already
 * validated isolated-world events as a chrome CustomEvent, and replies wait in a
 * memory outbox the bridge drains.
 */
export function useWebviewAutofill(owner: string, pageId: string | undefined, url: string | undefined): void {
  const urlRef = useRef(url)
  urlRef.current = url
  let originKey = ''
  try { originKey = url === undefined ? '' : new URL(url).origin } catch { originKey = '' }
  useEffect(() => {
    if (pageId === undefined || !/^\d+$/.test(pageId)) return undefined
    const scope = window as unknown as Record<string, unknown>
    const existingPages = scope[WEBVIEW_AUTOFILL_PAGES]
    const pages = typeof existingPages === 'object' && existingPages !== null && !Array.isArray(existingPages)
      ? existingPages as Record<string, number>
      : {}
    scope[WEBVIEW_AUTOFILL_PAGES] = pages
    pages[pageId] = (Number.isSafeInteger(pages[pageId]) ? pages[pageId] : 0) + 1
    const listener = (event: Event): void => {
      const detail = (event as CustomEvent<WebviewAutofillDetail>).detail
      if (detail === undefined || String(detail.guestId) !== pageId || typeof detail.token !== 'string') return
      if (typeof detail.message !== 'object' || detail.message === null || Array.isArray(detail.message)) return
      const token = detail.token
      const deliver = (message: Record<string, unknown>): void => {
        const scope = window as unknown as Record<string, unknown>
        const existing = scope[WEBVIEW_AUTOFILL_OUTBOX]
        const outbox = Array.isArray(existing) ? existing as unknown[] : []
        scope[WEBVIEW_AUTOFILL_OUTBOX] = outbox
        outbox.push({ guestId: pageId, token, message })
        if (outbox.length > 100) outbox.splice(0, outbox.length - 100)
        console.debug(WEBVIEW_AUTOFILL_FLUSH)
      }
      const observedUrl = typeof detail.url === 'string' && /^https?:\/\//u.test(detail.url) ? detail.url : urlRef.current
      void handleAutofillMessage({ owner, pageId, url: observedUrl, token, deliver }, detail.message as Record<string, unknown>).catch(() => {})
    }
    window.addEventListener(WEBVIEW_AUTOFILL_EVENT, listener)
    return () => {
      window.removeEventListener(WEBVIEW_AUTOFILL_EVENT, listener)
      const remaining = (Number.isSafeInteger(pages[pageId]) ? pages[pageId] : 1) - 1
      if (remaining <= 0) delete pages[pageId]
      else pages[pageId] = remaining
    }
  }, [owner, pageId, originKey])
}
