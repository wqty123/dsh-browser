import type { DesktopShellReport } from './desktop-shell.ts'

/** Automatic host maintenance belongs to the shell hosting this settings page before any install on disk. */
export function automaticMaintenanceTauriTarget(shell: DesktopShellReport): { readonly runtime: string; readonly root?: string } | undefined {
  if (shell.kind !== 'tauri' || shell.running !== true || shell.runtime === undefined) return undefined
  return { runtime: shell.runtime, ...shell.root === undefined ? {} : { root: shell.root } }
}
