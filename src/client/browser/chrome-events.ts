/** Browser-chrome UI events shared by carriers and the common view. */

export const BROWSER_POPUP_EVENT = 'dsh-browser:popup-request'
export const BROWSER_SHORTCUT_EVENT = 'dsh-browser:chrome-shortcut'

export interface BrowserPopupEventDetail {
  readonly tabId?: string
  readonly url: string
}

export interface BrowserShortcutEventDetail {
  readonly tabId?: string
  readonly sourcePageId?: string
  readonly shortcut: 'find' | 'zoom-in' | 'zoom-out' | 'zoom-reset'
}

export function announceBrowserPopup(detail: BrowserPopupEventDetail): void {
  window.dispatchEvent(new CustomEvent(BROWSER_POPUP_EVENT, { detail }))
}

export function announceBrowserShortcut(detail: BrowserShortcutEventDetail): void {
  window.dispatchEvent(new CustomEvent(BROWSER_SHORTCUT_EVENT, { detail }))
}
