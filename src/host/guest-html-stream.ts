const MAX_TAG_CHARS = 64 * 1024
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'])

type ScanState = 'data' | 'comment' | 'rawtext'

export function decodeHtmlAttribute(value: string): string {
  const named: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }
  return value.replace(/&(?:#(x[\da-f]+|\d+);?|(amp|quot|apos|lt|gt);)/giu, (match, numeric?: string, name?: string) => {
    if (numeric === undefined) return named[name?.toLowerCase() ?? ''] ?? match
    const point = /^x/iu.test(numeric) ? Number.parseInt(numeric.slice(1), 16) : Number(numeric)
    return point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? '\ufffd' : String.fromCodePoint(point)
  })
}

function findTagEnd(text: string, start: number): number {
  let quote: string | undefined
  for (let index = start + 1; index < text.length; index++) {
    const character = text[index]!
    if (quote !== undefined) {
      if (character === quote) quote = undefined
    } else if (character === '"' || character === "'") quote = character
    else if (character === '>') return index + 1
  }
  return -1
}

function tagParts(tag: string): { closing: boolean, name: string } | undefined {
  const match = /^<(\/?)([a-z][\w:-]*)/iu.exec(tag)
  return match === null ? undefined : { closing: match[1] === '/', name: match[2]!.toLowerCase() }
}

function policyMetaTag(tag: string): boolean {
  if (!/^<meta\b/iu.test(tag)) return false
  for (const attribute of tag.matchAll(/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu)) {
    if (attribute[1]?.toLowerCase() !== 'http-equiv') continue
    const policy = decodeHtmlAttribute(attribute[2] ?? attribute[3] ?? attribute[4] ?? '').trim().toLowerCase()
    return policy === 'content-security-policy' || policy === 'content-security-policy-report-only'
  }
  return false
}

function rawCloseIndex(text: string, name: string): number {
  const lower = text.toLowerCase()
  const needle = '</' + name
  let index = 0
  for (;;) {
    index = lower.indexOf(needle, index)
    if (index === -1) return -1
    const next = text[index + needle.length]
    if (next === undefined || /[\s/>]/u.test(next)) return index
    index += needle.length
  }
}

function tooMuchMarkup(): Error {
  return new Error('guest proxy: HTML markup token exceeds 64 KiB')
}

/** Remove browser-enforced meta policies from a complete document without touching literal markup. */
export function stripDocumentPolicies(html: string): string {
  const stream = new DocumentPolicyStripStream()
  return Buffer.concat([stream.write(Buffer.from(html, 'utf8')), stream.end()]).toString('utf8')
}

/**
 * Incrementally removes meta CSP policies while preserving every other byte.
 * Only one incomplete tag, comment tail, or raw-text close prefix is retained, so a compressed
 * response of any decoded size can stream through the host without proportional memory growth.
 */
export class DocumentPolicyStripStream {
  private pending = ''
  private state: ScanState = 'data'
  private rawName = ''

  write(chunk: Uint8Array): Uint8Array {
    this.pending += Buffer.from(chunk).toString('latin1')
    return Buffer.from(this.process(false), 'latin1')
  }

  end(): Uint8Array {
    return Buffer.from(this.process(true), 'latin1')
  }

  private process(final: boolean): string {
    let output = ''
    while (this.pending.length > 0) {
      if (this.state === 'comment') {
        const close = this.pending.indexOf('-->')
        if (close === -1) {
          const keep = final ? 0 : 2
          output += this.pending.slice(0, Math.max(0, this.pending.length - keep))
          this.pending = final ? '' : this.pending.slice(-keep)
          break
        }
        output += this.pending.slice(0, close + 3)
        this.pending = this.pending.slice(close + 3)
        this.state = 'data'
        continue
      }
      if (this.state === 'rawtext') {
        const close = rawCloseIndex(this.pending, this.rawName)
        if (close === -1) {
          const keep = final ? 0 : this.rawName.length + 3
          output += this.pending.slice(0, Math.max(0, this.pending.length - keep))
          this.pending = final ? '' : this.pending.slice(-keep)
          break
        }
        const end = findTagEnd(this.pending, close)
        if (end === -1) {
          if (this.pending.length - close > MAX_TAG_CHARS) throw tooMuchMarkup()
          if (final) {
            output += this.pending
            this.pending = ''
          }
          break
        }
        output += this.pending.slice(0, end)
        this.pending = this.pending.slice(end)
        this.state = 'data'
        this.rawName = ''
        continue
      }
      const open = this.pending.indexOf('<')
      if (open === -1) {
        output += this.pending
        this.pending = ''
        break
      }
      output += this.pending.slice(0, open)
      this.pending = this.pending.slice(open)
      if (this.pending.length < 2 && !final) break
      if ('<!--'.startsWith(this.pending) && this.pending.length < 4 && !final) break
      if (this.pending.startsWith('<!--')) {
        output += '<!--'
        this.pending = this.pending.slice(4)
        this.state = 'comment'
        continue
      }
      const next = this.pending[1]
      if (next !== undefined && (/[a-z/?!]/iu.test(next))) {
        const end = findTagEnd(this.pending, 0)
        if (end === -1) {
          if (this.pending.length > MAX_TAG_CHARS) throw tooMuchMarkup()
          if (final) {
            output += this.pending
            this.pending = ''
          }
          break
        }
        const tag = this.pending.slice(0, end)
        this.pending = this.pending.slice(end)
        const parts = tagParts(tag)
        if (!policyMetaTag(tag)) output += tag
        if (parts !== undefined && !parts.closing && RAW_TEXT_ELEMENTS.has(parts.name)) {
          this.state = 'rawtext'
          this.rawName = parts.name
        }
        continue
      }
      output += this.pending[0]
      this.pending = this.pending.slice(1)
    }
    return output
  }
}
