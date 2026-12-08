/** Unicode safety for text that crosses from pages/tools into a durable model conversation. */

/** Replace lone UTF-16 surrogates with U+FFFD so strict JSON decoders can read the transcript. */
export function sanitizeUnicodeText(value: string): string {
  let output = ''
  let copied = 0
  let changed = false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    const high = code >= 0xd800 && code <= 0xdbff
    const low = code >= 0xdc00 && code <= 0xdfff
    if (high && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1
        continue
      }
    }
    if (!high && !low) continue
    output += value.slice(copied, index) + '\ufffd'
    copied = index + 1
    changed = true
  }
  return changed ? output + value.slice(copied) : value
}

/** Sanitize the text blocks a tool renderer returns; image attachments and other fields pass through. */
export function sanitizeRenderBlocks(blocks: readonly unknown[]): readonly unknown[] {
  return blocks.map(block => {
    if (block === null || typeof block !== 'object') return block
    const text = (block as { text?: unknown }).text
    return typeof text === 'string' ? { ...(block as object), text: sanitizeUnicodeText(text) } : block
  })
}

/** Truncate to a UTF-16 unit budget without splitting a surrogate pair. */
export function truncateUtf16(value: string, limit: number, suffix = ''): string {
  if (!Number.isFinite(limit) || limit < 0) throw new RangeError('a non-negative UTF-16 unit limit is required')
  let end = 0
  let used = 0
  while (end < value.length) {
    const code = value.charCodeAt(end)
    const next = end + 1 < value.length ? value.charCodeAt(end + 1) : 0
    const width = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1
    if (used + width > limit) break
    end += width
    used += width
  }
  return end >= value.length ? value : value.slice(0, end) + suffix
}
