/**
 * Small state machine behind the built-in Electron window's download toast.
 * Kept pure so the toolbar-facing transitions are testable without spawning
 * an Electron child.
 * @module dsh-browser/browser-electron/download-toast
 */

export interface DownloadToastItem {
  readonly id: string
  readonly filename: string
  readonly state: 'progressing' | 'completed' | 'interrupted' | 'cancelled'
  readonly received: number
  readonly total: number
  readonly path?: string
}

/** Visible rows: active downloads first, then terminal ones, newest first. */
export function upsertDownloadToast(rows: readonly DownloadToastItem[], next: DownloadToastItem): DownloadToastItem[] {
  const without = rows.filter(row => row.id !== next.id)
  const merged = [next, ...without].slice(0, 6)
  const priority = (row: DownloadToastItem): number => row.state === 'progressing' ? 0 : 1
  return merged.sort((a, b) => priority(a) - priority(b))
}
