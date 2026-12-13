/** The built-in Electron browser's merged everyday/reference context menu. */

import { clipboard, ClipboardItem, Menu } from 'electron'
import { referenceMenuTemplate } from '../browser-reference/entry.ts'
import { sendUserAction } from './host-windows.ts'


/** Copy an image, using frame-local rasterisation for images Chromium cannot copy cross-process. */
function copyImage(contents: import('electron').WebContents, params: { x: number; y: number; srcURL: string; frame?: import('electron').WebFrameMain | null }): void {
  contents.copyImageAt(params.x, params.y)
  // `copyImageAt` silently misses images in cross-site iframes (the point is in
  // outer-frame coordinates while the image belongs to another renderer). Same-process
  // frames do not have that failure, so leave the native result untouched there.
  // For an out-of-process frame the context-menu params carry the exact frame,
  // which can be scripted even when the embedder cannot: rasterise that frame's
  // image there and overwrite the clipboard only when extraction produced a PNG.
  if (params.frame === undefined || params.frame === null || params.frame.processId === contents.mainFrame.processId) return
  if (typeof params.srcURL !== 'string' || params.srcURL === '') return
  void copyFrameImage(params.frame, params.srcURL).catch(() => { /* keep any native copy */ })
}

/** Rasterise an image inside the frame that owns it and place the PNG on the clipboard. */
async function copyFrameImage(frame: import('electron').WebFrameMain, srcUrl: string): Promise<void> {
  const result = await frame.executeJavaScript(`(async () => {
    const wanted = ${JSON.stringify(srcUrl)}
    const images = Array.from(document.images)
    // Context-menu srcURL is the resource Chromium actually displayed. Prefer
    // currentSrc so a responsive image whose fallback happens to equal that URL
    // cannot shadow the clicked image; the src fallback only covers older edge data.
    const image = images.find(candidate => candidate.currentSrc === wanted) ?? images.find(candidate => candidate.src === wanted)
    if (!(image instanceof HTMLImageElement)) return undefined
    if (!image.complete || image.naturalWidth === 0) {
      try { await image.decode() } catch { /* use whatever is already decoded */ }
    }
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) return undefined
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const context = canvas.getContext('2d')
    if (context === null) return undefined
    context.drawImage(image, 0, 0)
    return canvas.toDataURL('image/png')
  })()`)
  if (typeof result !== 'string' || !result.startsWith('data:image/png;base64,')) return
  const bytes = Buffer.from(result.slice('data:image/png;base64,'.length), 'base64')
  if (bytes.length === 0) return
  await clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })])
}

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
      const imageParams = { x: params.x, y: params.y, srcURL: params.srcURL, frame: params.frame }
      everyday.push({ label: 'Copy image', click: () => copyImage(contents, imageParams) })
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
