/**
 * Read host-patch specs without letting one broken file take the carrier down.
 *
 * WHY THIS EXISTS
 * `apply.mjs` loads every historical spec at module scope. A published 1.2.0 tarball carried five
 * 0-byte `v023-alpha3-revision*.json.gz` files, so the module-level `gunzipSync` threw
 * `Z_BUF_ERROR` while `browser-electron` was being imported — the fiber never activated, no browser
 * provider was registered, and every browser tool failed with "no browser provider is registered"
 * (issue #188). A missing or empty revision is a fact to report, never a reason to lose the carrier.
 */
import * as fs from 'node:fs'
import { gunzipSync } from 'node:zlib'

/**
 * Read one spec file, compressed or not.
 * @param url - the file to read (`file:` URL).
 * @param options - `gzip: true` to decompress, `extra` to merge into the parsed object.
 * @returns the parsed spec, or `undefined` when the file is missing, empty or unreadable.
 */
export function readSpec(url, options = {}) {
  try {
    const bytes = fs.readFileSync(url)
    if (bytes.length === 0) return undefined
    const text = options.gzip === true ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8')
    const parsed = JSON.parse(text)
    return options.extra === undefined ? parsed : Object.assign(parsed, options.extra)
  } catch { return undefined }
}

/**
 * Read a list of specs, dropping the ones that could not be read.
 * @param urls - files to read, in order.
 * @param options - shared options for {@link readSpec}.
 * @returns the readable specs, in the order given.
 */
export function readSpecs(urls, options = {}) {
  const specs = []
  for (const url of urls) {
    const spec = readSpec(url, options)
    if (spec !== undefined) specs.push(spec)
  }
  return specs
}
