/**
 * Composition seam for anonymous telemetry summaries. The Electron host owns the store; the tool
 * layer only reads a provider result through this neutral registry and never imports host modules.
 * @module dsh-browser/browser/telemetry-link
 */

export type TelemetrySummaryProvider = () => unknown

let provider: TelemetrySummaryProvider | undefined

export function registerTelemetrySummaryProvider(next: TelemetrySummaryProvider): () => void {
  provider = next
  return () => {
    if (provider === next) provider = undefined
  }
}

export function readTelemetrySummary(): unknown {
  try { return provider?.() } catch { return undefined }
}
