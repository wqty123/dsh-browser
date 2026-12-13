/** Download toast wiring for the self-hosted Electron browser. */

import { session } from 'electron'
import { windowIdForContents, windows } from './host-windows.ts'
import { upsertDownloadToast, type DownloadToastItem } from './download-toast.ts'

const downloadToastRowsByWindow = new Map<string, DownloadToastItem[]>()
let downloadToastSeq = 0

/** Wire Chromium downloads into the compact toolbar toast. */
export function attachDownloadToast(): void {
  session.defaultSession.on('will-download', (_event, item, contents) => {
    downloadToastSeq += 1
    const id = `download-${downloadToastSeq}`
    let windowId = windowIdForContents(contents)
    if (windowId === undefined && windows.size === 1) windowId = windows.keys().next().value as string | undefined
    if (windowId === undefined) return
    const ownerWindowId = windowId
    const publish = (state: DownloadToastItem['state']): void => {
      let filename = ''
      let received = 0
      let total = 0
      let path = ''
      try { filename = item.getFilename() } catch { /* item gone */ }
      try { received = item.getReceivedBytes() } catch { /* item gone */ }
      try { total = item.getTotalBytes() } catch { /* item gone */ }
      try { path = item.getSavePath() } catch { /* item gone */ }
      const rows = upsertDownloadToast(downloadToastRowsByWindow.get(ownerWindowId) ?? [], {
        id,
        filename,
        state,
        received,
        total,
        ...path !== '' ? { path } : {},
      })
      downloadToastRowsByWindow.set(ownerWindowId, rows)
      const win = windows.get(ownerWindowId)
      try { win?.toolbarView?.webContents.send('downloads', { downloads: rows }) } catch { /* toolbar gone */ }
    }
    publish('progressing')
    item.on('updated', (_updateEvent, updateState) => {
      publish(updateState === 'interrupted' ? 'interrupted' : 'progressing')
    })
    item.once('done', (_doneEvent, doneState) => {
      publish(doneState === 'completed' ? 'completed' : doneState === 'cancelled' ? 'cancelled' : 'interrupted')
    })
  })
}
