import { readFileSync } from 'node:fs'
import type { ReferenceStore } from './store.ts'
import { collectAssetKeys, encodeReferenceExport } from './export.ts'
import type { ExportAsset, ReferenceExportFormat } from './export.ts'
import { sniffImageMime } from './service-contracts.ts'
import type { BrowserReferenceDraftAdapter } from './service-contracts.ts'

export async function insertReferenceIntoDraft(
  store: ReferenceStore,
  adapter: BrowserReferenceDraftAdapter | undefined,
  referenceId: string,
): Promise<{ readonly ok: boolean; readonly reason?: string }> {
  const reference = store.get(referenceId)
  if (reference === undefined) return { ok: false, reason: 'reference-not-found' }
  if (adapter === undefined) return { ok: false, reason: 'draft-adapter-unavailable' }
  const sessionId = reference.owner.sessionId
  if (sessionId === undefined || sessionId === '') return { ok: false, reason: 'reference-has-no-session' }
  try {
    const result = await adapter.insertReference(reference, { sessionId, focus: false })
    return result.applied ? { ok: true } : { ok: false, reason: result.reason ?? 'draft-adapter-refused' }
  } catch (error) {
    return { ok: false, reason: String(error instanceof Error ? error.message : error) }
  }
}

export function exportReferenceBundle(
  store: ReferenceStore,
  assetPath: (assetKey: string) => string | undefined,
  options: { readonly format: ReferenceExportFormat; readonly sessionId?: string },
  exportedAt: Date,
): { readonly fileName: string; readonly mime: string; readonly body: Buffer } {
  const references = store.list(options.sessionId === undefined ? {} : { sessionId: options.sessionId })
  const assets: ExportAsset[] = []
  for (const assetKey of collectAssetKeys(references)) {
    const file = assetPath(assetKey)
    if (file === undefined) continue
    let bytes: Buffer
    try { bytes = readFileSync(file) } catch { continue }
    let meta: { readonly mime?: unknown; readonly sourceUrl?: unknown } = {}
    try { meta = JSON.parse(readFileSync(file.replace(/\.bin$/u, '.json'), 'utf8')) as typeof meta } catch { /* legacy asset without a sidecar */ }
    const mime = typeof meta.mime === 'string' && meta.mime !== '' ? meta.mime : sniffImageMime(bytes)
    if (mime === undefined) continue
    assets.push({
      assetKey,
      mime,
      bytes,
      ...typeof meta.sourceUrl === 'string' && meta.sourceUrl !== '' ? { sourceUrl: meta.sourceUrl } : {},
    })
  }
  return encodeReferenceExport({ references, assets, exportedAt: exportedAt.toISOString() }, options.format)
}
