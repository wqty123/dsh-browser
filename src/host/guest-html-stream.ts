const MAX_TAG_CHARS = 64 * 1024
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'])

type ScanState = 'data' | 'comment' | 'tag' | 'rawtext' | 'metadecide'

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

function incompleteTagScan(text: string): { quote: string | undefined, lastNonSpace: string } {
  let quote: string | undefined
  let lastNonSpace = ''
  for (let index = 1; index < text.length; index++) {
    const character = text[index]!
    if (quote !== undefined) {
      if (character === quote) quote = undefined
    } else if (character === '"' || character === "'") quote = character
    else if (!/\s/u.test(character)) lastNonSpace = character
  }
  return { quote, lastNonSpace }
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

/** Remove browser-enforced meta policies from a complete document without touching literal markup. */
export function stripDocumentPolicies(html: string, xml = false): string {
  const stream = new DocumentPolicyStripStream(xml)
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
  private tagQuote: string | undefined
  private tagRawName = ''
  private tagLastNonSpace = ''
  private metaOpen = ''
  private readonly xml: boolean

  constructor(xml = false) {
    this.xml = xml
  }

  write(chunk: Uint8Array): Uint8Array {
    this.pending += Buffer.from(chunk).toString('latin1')
    return Buffer.from(this.process(false), 'latin1')
  }

  end(): Uint8Array {
    return Buffer.from(this.process(true), 'latin1')
  }

  private process(final: boolean): string {
    let output = ''
    while (this.pending.length > 0 || this.state === 'metadecide') {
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
          if (final) {
            output += this.pending
            this.pending = ''
          } else if (this.pending.length - close > MAX_TAG_CHARS) {
            const scan = incompleteTagScan(this.pending.slice(close))
            output += this.pending
            this.pending = ''
            this.state = 'tag'
            this.tagQuote = scan.quote
            this.tagLastNonSpace = scan.lastNonSpace
            this.tagRawName = ''
          }
          break
        }
        output += this.pending.slice(0, end)
        this.pending = this.pending.slice(end)
        this.state = 'data'
        this.rawName = ''
        continue
      }
      if (this.state === 'metadecide') {
        let index = 0
        while (index < this.pending.length && /\s/u.test(this.pending[index]!)) index++
        const rest = this.pending.slice(index)
        const lower = rest.toLowerCase()
        const closeNeedle = '</meta'
        let pairedEnd = -1
        let decisionNeeded = rest === '' && !final
        if (rest !== '' && lower.startsWith(closeNeedle)) {
          const end = rest.indexOf('>', closeNeedle.length)
          if (end !== -1 && /^<\/meta\s*>$/iu.test(rest.slice(0, end + 1))) pairedEnd = end + 1
          else if (end === -1 && !final && rest.length <= 64) decisionNeeded = true
        } else if (rest !== '' && closeNeedle.startsWith(lower) && !final) decisionNeeded = true
        if (pairedEnd !== -1) {
          this.pending = rest.slice(pairedEnd)
          this.metaOpen = ''
          this.state = 'data'
          continue
        }
        if (decisionNeeded && this.pending.length <= 1024) break
        output += this.metaOpen
        this.metaOpen = ''
        this.state = 'data'
        continue
      }
      if (this.state === 'tag') {
        let end = -1
        for (let index = 0; index < this.pending.length; index++) {
          const character = this.pending[index]!
          if (this.tagQuote !== undefined) {
            if (character === this.tagQuote) this.tagQuote = undefined
          } else if (character === '"' || character === "'") this.tagQuote = character
          else if (character === '>') {
            end = index + 1
            break
          } else if (!/\s/u.test(character)) this.tagLastNonSpace = character
        }
        if (end === -1) {
          output += this.pending
          this.pending = ''
          break
        }
        output += this.pending.slice(0, end)
        this.pending = this.pending.slice(end)
        const selfClosing = this.xml && this.tagLastNonSpace === '/'
        this.state = this.tagRawName !== '' && !selfClosing ? 'rawtext' : 'data'
        this.rawName = this.state === 'rawtext' ? this.tagRawName : ''
        this.tagRawName = ''
        this.tagQuote = undefined
        this.tagLastNonSpace = ''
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
          if (final) {
            output += this.pending
            this.pending = ''
          } else if (this.pending.length > MAX_TAG_CHARS) {
            const scan = incompleteTagScan(this.pending)
            const parts = tagParts(this.pending)
            output += this.pending
            this.pending = ''
            this.state = 'tag'
            this.tagQuote = scan.quote
            this.tagLastNonSpace = scan.lastNonSpace
            this.tagRawName = parts !== undefined && !parts.closing && RAW_TEXT_ELEMENTS.has(parts.name) ? parts.name : ''
          }
          break
        }
        const tag = this.pending.slice(0, end)
        this.pending = this.pending.slice(end)
        const parts = tagParts(tag)
        const policy = policyMetaTag(tag)
        if (end > MAX_TAG_CHARS || !policy) output += tag
        const selfClosing = this.xml && /\/\s*>$/u.test(tag)
        if (policy && end <= MAX_TAG_CHARS && this.xml && !selfClosing) {
          this.metaOpen = tag
          this.state = 'metadecide'
        } else if (parts !== undefined && !parts.closing && !selfClosing && RAW_TEXT_ELEMENTS.has(parts.name)) {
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
