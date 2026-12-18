/**
 * Process-local carrier reselection seam.
 *
 * The browser-electron entry owns carrier selection; the handoff tool only writes the
 * persisted setting. This seam lets that write take effect immediately when both halves
 * are loaded in the same plugin process, while keeping the settings-file watcher as the
 * fallback for older/separate runtimes.
 * @module dsh-browser/browser-electron/carrier-control
 */

type CarrierChooser = () => void

let activeChooser: CarrierChooser | undefined

/** Register the live carrier chooser; returns its unregistration. */
export function registerCarrierChooser(chooser: CarrierChooser): () => void {
  activeChooser = chooser
  return () => {
    if (activeChooser === chooser) activeChooser = undefined
  }
}

/** Re-run carrier selection now. False means no live chooser is registered here. */
export function rechooseCarrier(): boolean {
  if (activeChooser === undefined) return false
  activeChooser()
  return true
}
