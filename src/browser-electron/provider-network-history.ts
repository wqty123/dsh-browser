/**
 * Fixed operation bridge for bounded CDP network history.
 * @module dsh-browser/browser-electron/provider-network-history
 */
import type { BrowserExecuteResult } from '../browser/types.ts'
import type { ElectronViewHandle } from './provider-types.ts'

/** Read one view's network history, or report honest degradation when the carrier lacks CDP. */
export async function networkHistoryOperation(handle: ElectronViewHandle, reset: boolean): Promise<BrowserExecuteResult> {
  const read = handle.getNetworkHistory
  if (read === undefined) {
    return { ok: true, value: { supported: false, entries: [], reason: 'this carrier does not expose a CDP Network event stream' } }
  }
  try {
    return { ok: true, value: { supported: true, entries: await read.call(handle, { reset }) } }
  } catch (error) {
    return { ok: true, value: { supported: false, entries: [], reason: `CDP network history is unavailable: ${error instanceof Error ? error.message : String(error)}` } }
  }
}
