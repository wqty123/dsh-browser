/**
 * Incremental proxy rewriting for HTML documents.
 *
 * The rewrite used to buffer the whole document (up to 4 MB) before byte one reached the guest,
 * because {@link rewriteDocument} needed the complete string. Every transformation it performs is
 * token-local, though: tags are rewritten once their `>` arrives, only `<style>` content needs
 * buffering, and everything else streams. {@link DocumentRewriteStream} emits output as upstream
 * bytes arrive, retaining at most one incomplete tag, comment tail, or raw-text close prefix.
 *
 * The stream operates on strings treated as byte sequences (latin1-decoded chunks in the proxy):
 * every pattern it matches is ASCII, so multi-byte sequences pass through untouched.
 * @module dsh-builtin-browser/host/guest-html-rewrite
 */
import { GUEST_DOWNLOAD_PARAM, GUEST_ROUTE } from '../../assets/browser-policy.mjs'
import { decodeHtmlAttribute } from './guest-html-stream.ts'
import { rewriteCss } from './guest-css.ts'
import { rewriteJavaScriptNavigation } from './guest-js.ts'
import { guestPath } from './guest-paths.ts'
import type { BodyTransform } from './guest-body.ts'

const MAX_TAG_CHARS = 64 * 1024
/** Inline style blocks beyond this stream through unrewritten rather than growing memory without bound. */
const MAX_STYLE_CHARS = 1024 * 1024
/** Inline scripts beyond this pass through unrewritten rather than growing memory without bound. */
const MAX_SCRIPT_CHARS = 4 * 1024 * 1024
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'])

function escapeAttribute(value: string, quote: string): string {
  return value.replace(/[&<>"'`=\s]/gu, char => {
    if (char === '&') return '&amp;'
    if (char === '<') return '&lt;'
    if (char === '>') return '&gt;'
    return quote === '' || char === quote ? `&#${char.codePointAt(0)};` : char
  })
}

export function proxyReference(raw: string, base: URL, accessToken = '', extraQuery = ''): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return undefined
  try {
    const absolute = new URL(trimmed, base)
    if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') return undefined
    return guestPath(absolute.href, accessToken, extraQuery)
  } catch {
    return undefined
  }
}

function downloadReference(rewritten: string | undefined, downloadName: string | undefined): string | undefined {
  if (rewritten === undefined || downloadName === undefined) return rewritten
  const url = new URL(rewritten, 'https://guest.invalid')
  url.searchParams.set(GUEST_DOWNLOAD_PARAM, downloadName)
  return url.pathname + url.search + url.hash
}

function tagDownloadName(tag: string): string | undefined {
  if (!/^<a\b/iu.test(tag)) return undefined
  for (const attribute of tag.matchAll(/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu)) {
    if (attribute[1]?.toLowerCase() === 'download') return decodeHtmlAttribute(attribute[2] ?? attribute[3] ?? attribute[4] ?? '')
  }
  return undefined
}

/** Rewrite one complete open tag so its references stay inside the proxy. */
export function rewriteTagAttributes(tag: string, base: URL, accessToken = '', extraQuery = ''): string {
  const proxied = (raw: string): string | undefined => proxyReference(raw, base, accessToken, extraQuery)
  const isLink = /^<link\b/iu.test(tag)
  const downloadName = tagDownloadName(tag)
  const rewritten = tag.replace(
    /(\s+)([^\s"'<>/=]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))/gu,
    (match, space: string, name: string, equals: string, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
      const value = decodeHtmlAttribute(doubleQuoted ?? singleQuoted ?? bare ?? '')
      const attribute = name.toLowerCase()
      if (isLink && attribute === 'integrity') return ''
      if (attribute === 'crossorigin' && value.trim().toLowerCase() === 'use-credentials') {
        const quote = singleQuoted === undefined ? '"' : "'"
        return space + name + equals + quote + 'anonymous' + quote
      }
      let next: string | undefined
      if (['href', 'src', 'poster', 'data-src', 'action'].includes(attribute)) {
        next = proxied(value)
        if (attribute === 'href') next = downloadReference(next, downloadName)
      }
      else if (attribute === 'srcset') {
        next = value.split(',').map(part => {
          const [url, descriptor] = part.trim().split(/\s+/u)
          const rewritten = url === undefined ? undefined : proxied(url)
          if (rewritten === undefined) return part.trim()
          return descriptor === undefined ? rewritten : `${rewritten} ${descriptor}`
        }).join(', ')
      } else if (attribute === 'style') next = rewriteCss(value, proxied)
      if (next === undefined) return match
      const quote = singleQuoted === undefined ? '"' : "'"
      return space + name + equals + quote + escapeAttribute(next, quote) + quote
    },
  )
  // opaque-image-cors: opaque-origin media requests otherwise go through ORB as no-cors.
  // The proxy answers CORS for the null origin, so media elements opt into CORS explicitly.
  if (/^<(?:img|video|audio|source)\b/iu.test(tag) && rewritten.includes(GUEST_ROUTE + '?') && !/\scrossorigin(?:\s|=|\/|>)/iu.test(rewritten)) {
    return rewritten.replace(/\/?>$/u, close => (close === '/>' ? ' crossorigin="anonymous"/>' : ' crossorigin="anonymous">'))
  }
  return rewritten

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

/**
 * Index of the raw-text close `</name` terminated by whitespace and `>`, or -1.
 * A close prefix cut off by the end of the input counts, so the caller waits for the rest
 * instead of flushing it as content.
 */
function rawCloseIndex(text: string, name: string): number {
  const lower = text.toLowerCase()
  const needle = '</' + name
  let index = 0
  for (;;) {
    index = lower.indexOf(needle, index)
    if (index === -1) return -1
    let cursor = index + needle.length
    while (cursor < text.length && /\s/u.test(text[cursor]!)) cursor++
    if (cursor >= text.length) return index
    if (text[cursor] === '>') return index
    index += needle.length
  }
}

export interface DocumentRewriteOptions {
  readonly base: URL
  readonly accessToken?: string
  readonly extraQuery?: string
  readonly xml?: boolean
  /** Markup injected right after the document's `<head>` open tag, with tag-level fallbacks. */
  readonly headInsert?: string
  /** Markup injected before the first `</body>` close tag, or appended at the end of the stream. */
  readonly bodyTail?: string
}

type ScanState = 'data' | 'comment' | 'cdata' | 'tagoverflow' | 'rawtext' | 'scripttext' | 'styletext' | 'metadecide'

/**
 * Incremental document rewriter implementing the guest-body transform contract.
 * Bytes are latin1-decoded on the way in and latin1-encoded on the way out, which is lossless
 * for any input because every rewritten construct is ASCII.
 */
export class DocumentRewriteStream implements BodyTransform {
  private pending = ''
  private state: ScanState = 'data'
  private rawName = ''
  private tagQuote: string | undefined
  private metaOpen = ''
  private headDone: boolean
  private tailDone: boolean
  private sawHtml = false
  private readonly base: URL
  private readonly accessToken: string
  private readonly extraQuery: string
  private readonly xml: boolean
  private readonly headInsert: string
  private readonly bodyTail: string

  constructor(options: DocumentRewriteOptions) {
    this.base = options.base
    this.accessToken = options.accessToken ?? ''
    this.extraQuery = options.extraQuery ?? ''
    this.xml = options.xml ?? false
    this.headInsert = options.headInsert ?? ''
    this.bodyTail = options.bodyTail ?? ''
    this.headDone = this.headInsert === ''
    this.tailDone = this.bodyTail === ''
  }

  private readonly decoder = new TextDecoder('utf-8')
  private readonly encoder = new TextEncoder()
  private outputCarry = ''

  write(chunk: Uint8Array): Uint8Array {
    let output = this.outputCarry + this.writeString(this.decoder.decode(chunk, { stream: true }))
    this.outputCarry = ''
    const last = output.charCodeAt(output.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) {
      this.outputCarry = output.slice(-1)
      output = output.slice(0, -1)
    }
    return this.encoder.encode(output)
  }

  end(): Uint8Array {
    const output = this.outputCarry + this.endString(this.decoder.decode())
    this.outputCarry = ''
    return this.encoder.encode(output)
  }

  writeString(text: string): string {
    this.pending += text
    return this.process(false)
  }

  endString(text = ''): string {
    this.pending += text
    return this.process(true)
  }

  private readonly proxied = (raw: string): string | undefined => proxyReference(raw, this.base, this.accessToken, this.extraQuery)

  private rawContent(content: string): string {
    if (this.state === 'styletext') return rewriteCss(content, this.proxied)
    if (this.state === 'scripttext' && content.length <= MAX_SCRIPT_CHARS) return rewriteJavaScriptNavigation(content)
    return content
  }

  /** Emit the head payload ahead of content the document should not have started with. */
  private headFallback(): string {
    if (this.headDone) return ''
    this.headDone = true
    return this.sawHtml ? '<head>' + this.headInsert + '</head>' : this.headInsert
  }

  private process(final: boolean): string {
    let output = ''
    for (;;) {
      if (this.state === 'comment' || this.state === 'cdata') {
        const closing = this.state === 'cdata' ? ']]>' : '-->'
        const close = this.pending.indexOf(closing)
        if (close === -1) {
          const keep = Math.max(0, this.pending.length - (closing.length - 1))
          if (final) { output += this.pending; this.pending = ''; this.state = 'data' }
          else if (keep > 0) { output += this.pending.slice(0, keep); this.pending = this.pending.slice(keep) }
          break
        }
        output += this.pending.slice(0, close + closing.length)
        this.pending = this.pending.slice(close + closing.length)
        this.state = 'data'
        continue
      }
      if (this.state === 'tagoverflow') {
        // A tag beyond the tag cap cannot be rewritten; scan its remainder for the end so
        // attribute quotes cannot be mistaken for markup, but emit it byte-identical.
        let end = -1
        for (let index = 0; index < this.pending.length; index++) {
          const character = this.pending[index]!
          if (this.tagQuote !== undefined) {
            if (character === this.tagQuote) this.tagQuote = undefined
          } else if (character === '"' || character === "'") this.tagQuote = character
          else if (character === '>') {
            end = index + 1
            break
          }
        }
        if (end === -1) {
          output += this.pending
          this.pending = ''
          break
        }
        output += this.pending.slice(0, end)
        this.pending = this.pending.slice(end)
        this.state = 'data'
        this.tagQuote = undefined
        continue
      }
      if (this.state === 'rawtext' || this.state === 'scripttext' || this.state === 'styletext') {
        const close = rawCloseIndex(this.pending, this.rawName)
        if (close === -1) {
          if (final) {
            output += this.rawContent(this.pending)
            this.pending = ''
            this.state = 'data'
            break
          }
          if (this.state === 'styletext' && this.pending.length <= MAX_STYLE_CHARS) break
          if (this.state === 'scripttext' && this.pending.length <= MAX_SCRIPT_CHARS) break
          const keep = this.rawName.length + 3
          output += this.pending.slice(0, Math.max(0, this.pending.length - keep))
          this.pending = this.pending.slice(-keep)
          // Inline style/script over the cap: the unrewritten remainder still renders, matching an oversized passthrough.
          if (this.state === 'styletext' || this.state === 'scripttext') this.state = 'rawtext'
          break
        }
        const end = findTagEnd(this.pending, close)
        if (end === -1) {
          if (final) {
            output += this.rawContent(this.pending)
            this.pending = ''
            this.state = 'data'
          } else if (this.pending.length - close > MAX_TAG_CHARS) {
            output += this.rawContent(this.pending.slice(0, close)) + this.pending.slice(close)
            this.pending = ''
            this.state = 'data'
            this.rawName = ''
          }
          break
        }
        const content = this.pending.slice(0, close)
        output += this.rawContent(content)
        output += this.pending.slice(close, end)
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
      // data state: emit text up to the next markup sign.
      const open = this.pending.indexOf('<')
      if (open === -1) {
        if (!this.headDone && /\S/u.test(this.pending)) output += this.headFallback()
        output += this.pending
        this.pending = ''
        break
      }
      const textBefore = this.pending.slice(0, open)
      if (!this.headDone && /\S/u.test(textBefore)) output += this.headFallback()
      output += textBefore
      this.pending = this.pending.slice(open)
      if (this.pending.length < 2 && !final) break
      if ('<!--'.startsWith(this.pending) && this.pending.length < 4 && !final) break
      if (this.pending.startsWith('<!--')) {
        output += '<!--'
        this.pending = this.pending.slice(4)
        this.state = 'comment'
        continue
      }
      if (this.pending.startsWith('<![CDATA[')) {
        if (!this.xml) {
          const bogus = this.pending.indexOf('>')
          if (bogus === -1) {
            if (final || this.pending.length > MAX_TAG_CHARS) {
              output += this.pending
              this.pending = ''
            }
            break
          }
          output += this.pending.slice(0, bogus + 1)
          this.pending = this.pending.slice(bogus + 1)
          continue
        }
        output += '<![CDATA['
        this.pending = this.pending.slice(9)
        this.state = 'cdata'
        continue
      }
      if (this.pending.startsWith('<!') || this.pending.startsWith('<?')) {
        const end = findTagEnd(this.pending, 0)
        if (end === -1) {
          if (final) { output += this.pending; this.pending = '' }
          break
        }
        output += this.pending.slice(0, end)
        this.pending = this.pending.slice(end)
        continue
      }
      const closing = this.pending[1] === '/'
      const nameStart = closing ? 2 : 1
      if (!final && this.pending.length < nameStart + 1) break
      const first = this.pending[nameStart] ?? ''
      if (!/[a-z]/iu.test(first)) {
        // Not markup the rewriter recognizes: the sign itself is literal text.
        output += this.pending[0]
        this.pending = this.pending.slice(1)
        continue
      }
      const end = findTagEnd(this.pending, 0)
      if (end === -1) {
        if (final) {
          output += this.pending
          this.pending = ''
        } else if (this.pending.length > MAX_TAG_CHARS) {
          let quote: string | undefined
          for (let index = 1; index < this.pending.length; index++) {
            const character = this.pending[index]!
            if (quote !== undefined) {
              if (character === quote) quote = undefined
            } else if (character === '"' || character === "'") quote = character
          }
          output += this.pending
          this.pending = ''
          this.state = 'tagoverflow'
          this.tagQuote = quote
        }
        break
      }
      const tag = this.pending.slice(0, end)
      this.pending = this.pending.slice(end)
      const parts = tagParts(tag)
      if (parts === undefined) {
        output += tag
        continue
      }
      if (parts.closing) {
        if (parts.name === 'body' && !this.tailDone) {
          output += this.headFallback() + this.bodyTail
          this.tailDone = true
        }
        output += tag
        continue
      }
      const selfClosing = this.xml && /\/\s*>$/u.test(tag)
      if (parts.name === 'html') this.sawHtml = true
      else if (parts.name !== 'head' && !this.headDone && !selfClosing) output += this.headFallback()
      const policy = policyMetaTag(tag)
      if (!policy) {
        output += rewriteTagAttributes(tag, this.base, this.accessToken, this.extraQuery)
        if (parts.name === 'head' && !this.headDone && !selfClosing) {
          output += this.headInsert
          this.headDone = true
        }
      } else if (this.xml && !selfClosing) {
        this.metaOpen = tag
        this.state = 'metadecide'
        continue
      }
      if (!selfClosing && RAW_TEXT_ELEMENTS.has(parts.name)) {
        this.state = parts.name === 'style' ? 'styletext' : parts.name === 'script' ? 'scripttext' : 'rawtext'
        this.rawName = parts.name
      }
    }
    if (final) {
      if (!this.headDone) output += this.headFallback()
      if (!this.tailDone) {
        output += this.bodyTail
        this.tailDone = true
      }
    }
    return output
  }
}

/**
 * Rewrite one document so its own links and assets stay inside the proxy.
 * @param html - the fetched document.
 * @param base - the original document URL used for relative references.
 * @param accessToken - opaque-guest capability to preserve in every rewritten reference.
 * @returns the rewritten document.
 */
export function rewriteDocument(html: string, base: URL, accessToken = '', xml = false): string {
  const stream = new DocumentRewriteStream({ base, accessToken, xml })
  return stream.writeString(html) + stream.endString()
}
