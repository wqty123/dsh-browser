/** The built-in Electron browser's merged everyday/reference context menu. */

import { clipboard, Menu } from 'electron'
import { referenceMenuTemplate } from '../browser-reference/entry.ts'
import { sendUserAction } from './host-windows.ts'

/** Install the single merged context menu on one page contents. */
export function attachBrowserContextMenu(
  contents: import('electron').WebContents,
  tabTargetForContents: (contents: import('electron').WebContents) => { windowId: string; viewId: string } | undefined,
  isToolbarContents: (contents: import('electron').WebContents) => boolean,
): void {
  contents.on('context-menu', (_event, params) => {
    if (isToolbarContents(contents)) return
    const target = tabTargetForContents(contents)
    if (target === undefined) return
    const { windowId, viewId } = target
    // The browser's ordinary edit items are kept in the SAME menu, so no second
    // adapter can pop another one over it (design §3.1:59). The real params
    // decide which reference actions exist, and the target travels with the
    // action so a collapsed selection cannot change what was clicked (§3.2/§3.3).
    const hasSelection = typeof params.selectionText === 'string' && params.selectionText.trim() !== ''
    const mediaType = typeof params.mediaType === 'string' ? params.mediaType : undefined
    const everyday: import('electron').MenuTemplateItem[] = []
    if (typeof params.linkURL === 'string' && params.linkURL !== '') {
      const linkUrl = params.linkURL
      everyday.push(
        { label: 'Open link in new tab', click: () => sendUserAction({ type: 'newTab', windowId, url: linkUrl }) },
        { label: 'Copy link address', click: () => clipboard.writeText(linkUrl) },
      )
    }
    if (mediaType === 'image' && Number.isFinite(params.x) && Number.isFinite(params.y)) {
      everyday.push({ label: 'Copy image', click: () => contents.copyImageAt(params.x, params.y) })
    }
    everyday.push(
      { label: 'Back', enabled: contents.canGoBack(), click: () => sendUserAction({ type: 'back', windowId, viewId }) },
      { label: 'Forward', enabled: contents.canGoForward(), click: () => sendUserAction({ type: 'forward', windowId, viewId }) },
      { label: 'Reload', click: () => sendUserAction({ type: 'reload', windowId, viewId }) },
      { type: 'separator' },
    )
    const referenceItems = referenceMenuTemplate({
      hasSelection,
      ...mediaType !== undefined ? { mediaType } : {},
    }).map(item => {
      if (item.kind === 'separator') return { type: 'separator' as const }
      if (item.kind === 'role') {
        if (item.role === undefined) return { type: 'separator' as const }
        return { role: item.role, label: item.label }
      }
      const target = item.target === undefined ? undefined : {
        kind: item.target,
        ...item.target === 'image' && typeof params.srcURL === 'string' && params.srcURL !== ''
          ? { srcUrl: params.srcURL } : {},
        ...Number.isFinite(params.x) ? { x: params.x } : {},
        ...Number.isFinite(params.y) ? { y: params.y } : {},
      }
      return {
        id: item.id,
        label: item.label,
        click: () => sendUserAction({
          type: 'capture-reference', windowId, entry: 'native-menu',
          ...target !== undefined ? { target } : {},
        }),
      }
    })
    try { Menu.buildFromTemplate([...everyday, ...referenceItems]).popup() } catch (error) {
      process.stderr.write(`[dsh-browser host] reference menu failed: ${String(error)}\n`)
    }
  })
}
