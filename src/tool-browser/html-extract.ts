/**
 * Zero-dependency HTML extraction for the browser-outside web fetch lane.
 *
 * This is deliberately a small practical parser, not a DOM implementation. It accepts the malformed
 * HTML commonly returned by public pages, prunes noise, and renders either Markdown or semantic HTML.
 * @module dsh-browser/tool-browser/html-extract
 */

interface HtmlNode {
  tag: string
  attrs: Record<string, string>
  children: Array<HtmlNode | HtmlText>
}

interface HtmlText {
  text: string
}

interface ParseFrame {
  tag: string
  emitted: boolean
  discard: boolean
  output: HtmlNode
}

interface ParseStack {
  frames: ParseFrame[]
  positions: Map<string, number[]>
  uncappedDepth: number
  noiseTag: string | undefined
  noiseDepth: number
}

interface SimpleSelector {
  tag?: string
  id?: string
  classes: string[]
  attrs: Array<{ name: string; value?: string }>
}

export interface HtmlExtraction {
  markdown: string
  cleanHtml: string
  title?: string
  spaShell: boolean
  hasComplexTable: boolean
  selectorMatched?: boolean
  visibleChars: number
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title'])
const DROP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed', 'svg', 'canvas', 'head'])
const CHROME_TAGS = new Set(['nav', 'footer', 'aside'])
const SEMANTIC_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'code', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
  'a', 'img', 'form', 'input', 'select', 'option', 'textarea', 'button', 'label', 'time',
  'section', 'article', 'main', 'figure', 'figcaption', 'details', 'summary', 'div', 'span',
])
const SAFE_ATTRS = new Set(['href', 'alt', 'title', 'role', 'aria-label', 'colspan', 'rowspan', 'scope', 'type', 'name', 'value', 'placeholder', 'datetime'])
const HEAD_TAGS = new Set(['base', 'basefont', 'bgsound', 'link', 'meta', 'noframes', 'script', 'style', 'template', 'title'])
const IMPLIED_SCOPE_BOUNDARIES = new Set(['applet', 'caption', 'html', 'table', 'td', 'th', 'marquee', 'object', 'template', 'menu'])
const P_CLOSING_TAGS = new Set(['address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'listing', 'main', 'menu', 'nav', 'ol', 'p', 'plaintext', 'pre', 'section', 'summary', 'table', 'ul', 'xmp'])
const BLOCK_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'dl', 'blockquote', 'pre', 'table', 'figure', 'details', 'section', 'article', 'main', 'div', 'form', 'hr'])
// Depth counts elements in the source tree; the document root is not counted.
const MAX_DEPTH = 256
const MAX_PARSE_DEPTH = MAX_DEPTH * 2

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", mdash: '—', ndash: '–', hellip: '…', copy: '©',
}

function isElement(value: HtmlNode | HtmlText | undefined): value is HtmlNode {
  return value !== undefined && 'tag' in value
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (entity, body: string) => {
    const key = body.toLowerCase()
    if (key.startsWith('#x') || key.startsWith('#')) {
      const code = Number.parseInt(key.slice(key.startsWith('#x') ? 2 : 1), key.startsWith('#x') ? 16 : 10)
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
    }
    return NAMED_ENTITIES[key] ?? entity
  })
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const match of source.matchAll(/([^\s=/>]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    const name = match[1].toLowerCase()
    if (name === '' || name.startsWith('!')) continue
    attrs[name] = decodeEntities(match[3] ?? match[4] ?? match[5] ?? '')
  }
  return attrs
}

function appendText(parent: HtmlNode, raw: string): void {
  if (raw === '') return
  const text = decodeEntities(raw)
  const last = parent.children[parent.children.length - 1]
  if (last !== undefined && 'text' in last) last.text += text
  else parent.children.push({ text })
}

function pushFrame(stack: ParseStack, frame: ParseFrame): void {
  const index = stack.frames.length
  stack.frames.push(frame)
  const positions = stack.positions.get(frame.tag) ?? []
  positions.push(index)
  stack.positions.set(frame.tag, positions)
}

function popFrame(stack: ParseStack): ParseFrame | undefined {
  const frame = stack.frames.pop()
  if (frame === undefined) return undefined
  const positions = stack.positions.get(frame.tag)
  positions?.pop()
  if (positions?.length === 0) stack.positions.delete(frame.tag)
  return frame
}

function truncateFrames(stack: ParseStack, length: number): void {
  while (stack.frames.length > length) popFrame(stack)
}

function isDiscarding(stack: ParseStack): boolean {
  return stack.frames[stack.frames.length - 1].discard || stack.noiseTag !== undefined
}

function appendOutputText(stack: ParseStack, raw: string): void {
  if (isDiscarding(stack)) return
  appendText(stack.frames[stack.frames.length - 1].output, raw)
}

function appendFlattenedBoundary(stack: ParseStack, tag: string, discard: boolean): void {
  if (!discard && !isDiscarding(stack) && BLOCK_TAGS.has(tag)) appendText(stack.frames[stack.frames.length - 1].output, ' ')
}

function addNoiseTag(stack: ParseStack, tag: string): void {
  if (stack.noiseTag !== undefined) return
  stack.noiseTag = tag
  stack.noiseDepth = stack.uncappedDepth + 1
}

function removeNoiseTag(stack: ParseStack, tag: string): void {
  if (stack.uncappedDepth === 0 || (tag === stack.noiseTag && stack.uncappedDepth === stack.noiseDepth - 1)) {
    stack.noiseTag = undefined
    stack.noiseDepth = 0
  }
}

function closeTag(stack: ParseStack, tag: string): ParseFrame | undefined {
  const index = stack.positions.get(tag)?.at(-1)
  if (index === undefined || index === 0) return undefined
  const frame = stack.frames[index]
  truncateFrames(stack, index)
  return frame
}

function lastOpenIndex(stack: ParseStack, tags: ReadonlySet<string>): number {
  let last = -1
  for (const tag of tags) last = Math.max(last, stack.positions.get(tag)?.at(-1) ?? -1)
  return last
}

function closeOpenTag(stack: ParseStack, tags: ReadonlySet<string>, boundaries: ReadonlySet<string> = new Set()): boolean {
  const tagIndex = lastOpenIndex(stack, tags)
  if (tagIndex <= 0 || tagIndex < lastOpenIndex(stack, boundaries)) return false
  truncateFrames(stack, tagIndex)
  return true
}

function closeImpliedEndTags(stack: ParseStack, tag: string): void {
  if (!HEAD_TAGS.has(tag) && tag !== 'html' && tag !== 'head') closeOpenTag(stack, new Set(['head']), IMPLIED_SCOPE_BOUNDARIES)
  if (P_CLOSING_TAGS.has(tag)) closeOpenTag(stack, new Set(['p']), IMPLIED_SCOPE_BOUNDARIES)
  if (tag === 'li') closeOpenTag(stack, new Set(['li']), new Set([...IMPLIED_SCOPE_BOUNDARIES, 'ul', 'ol']))
  if (tag === 'dt' || tag === 'dd') closeOpenTag(stack, new Set(['dt', 'dd']), new Set([...IMPLIED_SCOPE_BOUNDARIES, 'dl']))
  if (tag === 'tr') {
    closeOpenTag(stack, new Set(['td', 'th']), new Set(['tr', 'table', 'thead', 'tbody', 'tfoot']))
    closeOpenTag(stack, new Set(['tr']), new Set(['table', 'thead', 'tbody', 'tfoot']))
  }
  if (tag === 'td' || tag === 'th') closeOpenTag(stack, new Set(['td', 'th']), new Set(['tr', 'table', 'thead', 'tbody', 'tfoot']))
  const optionBoundaries = new Set([...IMPLIED_SCOPE_BOUNDARIES, 'select', 'datalist', 'optgroup'])
  if (tag === 'option') closeOpenTag(stack, new Set(['option']), optionBoundaries)
  if (tag === 'optgroup') {
    closeOpenTag(stack, new Set(['option']), optionBoundaries)
    closeOpenTag(stack, new Set(['optgroup']), new Set([...IMPLIED_SCOPE_BOUNDARIES, 'select', 'datalist']))
  }
}

function tagEnd(html: string, open: number): number {
  let quote: string | undefined
  let valueStart = false
  for (let index = open + 1; index < html.length; index += 1) {
    const char = html[index]
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      continue
    }
    if (valueStart) {
      if (char === '>') return index
      if (/\s/.test(char)) continue
      if (char === '"' || char === "'") quote = char
      valueStart = false
      continue
    }
    if (char === '=') valueStart = true
    else if (char === '>') return index
  }
  return -1
}

function parseHtml(html: string): HtmlNode {
  const root: HtmlNode = { tag: '#document', attrs: {}, children: [] }
  const stack: ParseStack = { frames: [], positions: new Map(), uncappedDepth: 0, noiseTag: undefined, noiseDepth: 0 }
  pushFrame(stack, { tag: root.tag, emitted: true, discard: false, output: root })
  let cursor = 0
  while (cursor < html.length) {
    const parentFrame = stack.frames[stack.frames.length - 1]
    const parent = parentFrame
    if (RAW_TEXT_TAGS.has(parent.tag)) {
      const close = new RegExp(`</${parent.tag}\\s*>`, 'i').exec(html.slice(cursor))
      const end = close === null ? html.length : cursor + close.index
      appendOutputText(stack, html.slice(cursor, end))
      cursor = close === null ? html.length : end + close[0].length
      popFrame(stack)
      continue
    }
    const open = html.indexOf('<', cursor)
    if (open < 0) {
      appendOutputText(stack, html.slice(cursor))
      break
    }
    appendOutputText(stack, html.slice(cursor, open))
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4)
      cursor = end < 0 ? html.length : end + 3
      continue
    }
    if (/^<!|^<\?/.test(html.slice(open, open + 2))) {
      const end = html.indexOf('>', open + 2)
      cursor = end < 0 ? html.length : end + 1
      continue
    }
    if (html.startsWith('</', open)) {
      const end = html.indexOf('>', open + 2)
      if (end < 0) break
      const tag = html.slice(open + 2, end).trim().split(/\s+/, 1)[0].toLowerCase()
      if (stack.uncappedDepth > 0) {
        stack.uncappedDepth -= 1
        removeNoiseTag(stack, tag)
      } else {
        const closed = closeTag(stack, tag)
        if (closed !== undefined && !closed.emitted) appendFlattenedBoundary(stack, tag, closed.discard)
      }
      cursor = end + 1
      continue
    }
    const end = tagEnd(html, open)
    if (end < 0) {
      appendOutputText(stack, html.slice(open + 1))
      break
    }
    const inside = html.slice(open + 1, end)
    const selfClosing = /\/\s*$/.test(inside)
    const body = selfClosing ? inside.replace(/\/\s*$/, '') : inside
    const firstSpace = body.search(/\s/)
    const tag = (firstSpace < 0 ? body : body.slice(0, firstSpace)).toLowerCase()
    if (!/^[a-z][a-z0-9:-]*$/.test(tag)) {
      cursor = end + 1
      continue
    }
    const node: HtmlNode = {
      tag,
      attrs: parseAttributes(firstSpace < 0 ? '' : body.slice(firstSpace + 1)),
      children: [],
    }
    if (stack.uncappedDepth === 0) closeImpliedEndTags(stack, tag)
    const current = stack.frames[stack.frames.length - 1]
    const depth = stack.frames.length + stack.uncappedDepth
    const leaf = selfClosing || VOID_TAGS.has(tag)
    const noise = unconditionalNoise(node)
    const emitted = !isDiscarding(stack) && (leaf || (stack.uncappedDepth === 0 && depth <= MAX_DEPTH))
    if (emitted) current.output.children.push(node)
    const discard = current.discard || (!emitted && noise)
    if (!leaf) {
      if (!emitted) appendFlattenedBoundary(stack, tag, discard)
      if (stack.uncappedDepth === 0 && depth <= MAX_PARSE_DEPTH) {
        pushFrame(stack, { tag, emitted, discard, output: emitted ? node : current.output })
      } else {
        if (noise) addNoiseTag(stack, tag)
        stack.uncappedDepth += 1
      }
    }
    cursor = end + 1
  }
  return root
}

function cloneNode<T extends HtmlNode | HtmlText>(node: T): T {
  if ('text' in node) return { text: node.text } as T
  return { tag: node.tag, attrs: { ...node.attrs }, children: node.children.map(child => cloneNode(child)) } as T
}

function walk(node: HtmlNode | HtmlText, visit: (element: HtmlNode) => void): void {
  if (!isElement(node)) return
  visit(node)
  for (const child of node.children) walk(child, visit)
}

function textContent(node: HtmlNode | HtmlText): string {
  if ('text' in node) return node.text
  return node.children.map(textContent).join('')
}

function normalizedText(node: HtmlNode | HtmlText): string {
  return textContent(node).replace(/\s+/g, ' ').trim()
}

function preformattedText(node: HtmlNode | HtmlText): string {
  if ('text' in node) return node.text
  if (node.tag === 'br') return '\n'
  return node.children.map(preformattedText).join('')
}

function visibleText(node: HtmlNode | HtmlText): string {
  if ('text' in node) return node.text
  if (DROP_TAGS.has(node.tag) || Object.hasOwn(node.attrs, 'hidden') || node.attrs['aria-hidden'] === 'true') return ''
  return node.children.map(visibleText).join('')
}

function firstElement(root: HtmlNode, tag: string): HtmlNode | undefined {
  let found: HtmlNode | undefined
  walk(root, element => {
    if (found === undefined && element.tag === tag) found = element
  })
  return found
}

function findTitle(root: HtmlNode): string | undefined {
  let title: string | undefined
  walk(root, element => {
    if (title === undefined && element.tag === 'title') title = normalizedText(element) || undefined
  })
  return title
}

function parseSimpleSelector(input: string): SimpleSelector | undefined {
  const selector: SimpleSelector = { classes: [], attrs: [] }
  let cursor = 0
  const readName = (): string => {
    const start = cursor
    while (cursor < input.length && !/[#.[]/.test(input[cursor])) cursor += 1
    return input.slice(start, cursor)
  }
  if (cursor < input.length && !/[#.[]/.test(input[cursor])) {
    selector.tag = readName().toLowerCase()
    if (selector.tag === '') return undefined
  }
  while (cursor < input.length) {
    const marker = input[cursor]
    cursor += 1
    if (marker === '#') {
      const value = readName()
      if (value === '') return undefined
      selector.id = value
    } else if (marker === '.') {
      const value = readName()
      if (value === '') return undefined
      selector.classes.push(value)
    } else if (marker === '[') {
      const end = input.indexOf(']', cursor)
      if (end < 0) return undefined
      const body = input.slice(cursor, end)
      const equals = body.indexOf('=')
      if (equals < 0) selector.attrs.push({ name: body.trim().toLowerCase() })
      else selector.attrs.push({ name: body.slice(0, equals).trim().toLowerCase(), value: body.slice(equals + 1).trim().replace(/^['"]|['"]$/g, '') })
      cursor = end + 1
    } else return undefined
  }
  return selector.tag !== undefined || selector.id !== undefined || selector.classes.length > 0 || selector.attrs.length > 0 ? selector : undefined
}

function parseSelector(input: string): SimpleSelector[] | undefined {
  const parts = input.trim().split(/\s+/).filter(part => part !== '')
  if (parts.length === 0) return undefined
  const parsed = parts.map(parseSimpleSelector)
  return parsed.every(part => part !== undefined) ? parsed as SimpleSelector[] : undefined
}

function matchesSimple(element: HtmlNode, selector: SimpleSelector): boolean {
  if (selector.tag !== undefined && element.tag !== selector.tag) return false
  if (selector.id !== undefined && element.attrs.id !== selector.id) return false
  const classes = new Set((element.attrs.class ?? '').split(/\s+/).filter(Boolean))
  if (!selector.classes.every(name => classes.has(name))) return false
  return selector.attrs.every(attr => Object.hasOwn(element.attrs, attr.name) && (attr.value === undefined || element.attrs[attr.name] === attr.value))
}

function pathMatches(path: HtmlNode[], selectors: SimpleSelector[]): boolean {
  const element = path[path.length - 1]
  if (!matchesSimple(element, selectors[selectors.length - 1])) return false
  let position = path.length - 2
  for (let index = selectors.length - 2; index >= 0; index -= 1) {
    while (position >= 0 && !matchesSimple(path[position], selectors[index])) position -= 1
    if (position < 0) return false
    position -= 1
  }
  return true
}

function selectElements(root: HtmlNode, selector: string): { matches: HtmlNode[]; valid: boolean } {
  const selectors = parseSelector(selector)
  if (selectors === undefined) return { matches: [], valid: false }
  const matches: HtmlNode[] = []
  const visitPath = (node: HtmlNode, path: HtmlNode[]): void => {
    const next = [...path, node]
    if (node.tag !== '#document' && pathMatches(next, selectors)) matches.push(node)
    for (const child of node.children) if (isElement(child)) visitPath(child, next)
  }
  visitPath(root, [])
  return { matches, valid: true }
}

function removeChildrenWhere(node: HtmlNode, drop: (element: HtmlNode) => boolean): void {
  node.children = node.children.filter(child => !isElement(child) || !drop(child))
  for (const child of node.children) if (isElement(child)) removeChildrenWhere(child, drop)
}

function hiddenOrChrome(element: HtmlNode): boolean {
  return DROP_TAGS.has(element.tag)
    || CHROME_TAGS.has(element.tag)
    || Object.hasOwn(element.attrs, 'hidden')
    || element.attrs['aria-hidden'] === 'true'
    || ['navigation', 'banner', 'contentinfo'].includes(element.attrs.role ?? '')
}

function unconditionalNoise(element: HtmlNode): boolean {
  return DROP_TAGS.has(element.tag) || Object.hasOwn(element.attrs, 'hidden') || element.attrs['aria-hidden'] === 'true'
}

function makeRoot(children: Array<HtmlNode | HtmlText>): HtmlNode {
  return { tag: '#document', attrs: {}, children }
}

function visibleLength(root: HtmlNode): number {
  return visibleText(root).replace(/\s+/g, ' ').trim().length
}

function findMainScope(root: HtmlNode): HtmlNode | undefined {
  const candidates: HtmlNode[] = []
  const visit = (node: HtmlNode, hidden: boolean): void => {
    const concealed = hidden || Object.hasOwn(node.attrs, 'hidden') || node.attrs['aria-hidden'] === 'true'
    if (!concealed && (node.tag === 'main' || node.tag === 'article' || node.attrs.role === 'main') && visibleLength(node) >= 200) candidates.push(node)
    for (const child of node.children) if (isElement(child)) visit(child, concealed)
  }
  visit(root, false)
  const ranked = candidates.map(node => ({ node, length: visibleLength(node) }))
  ranked.sort((a, b) => b.length - a.length)
  return ranked[0]?.node
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeAttribute(value: string): string {
  return escapeHtml(value).replace(/"/g, '&quot;')
}

function normalizedUrl(value: string): string {
  return value.replace(/[\t\r\n]/g, '')
}

function safeUrl(value: string): boolean {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return false
  try {
    const protocol = new URL(normalizedUrl(value), 'https://dsh.invalid/').protocol
    return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:' || protocol === 'tel:'
  } catch {
    return false
  }
}

function cleanAttributes(node: HtmlNode): string {
  const attrs: string[] = []
  for (const [name, value] of Object.entries(node.attrs)) {
    if (!SAFE_ATTRS.has(name) || name.startsWith('on')) continue
    if ((name === 'href' || name === 'src') && !safeUrl(value)) continue
    const outputValue = name === 'href' || name === 'src' ? normalizedUrl(value) : value
    attrs.push(outputValue === '' ? ` ${name}` : ` ${name}="${escapeAttribute(outputValue)}"`)
  }
  return attrs.join('')
}

function cleanChildren(children: Array<HtmlNode | HtmlText>, inPre = false): string {
  return children.map(child => cleanNode(child, inPre)).join('')
}

function cleanNode(node: HtmlNode | HtmlText, inPre = false): string {
  if ('text' in node) return escapeHtml(inPre ? node.text : node.text.replace(/\s+/g, ' '))
  if (!SEMANTIC_TAGS.has(node.tag)) {
    if (node.tag === 'div' || node.tag === 'span' || !DROP_TAGS.has(node.tag)) return cleanChildren(node.children, inPre || node.tag === 'pre')
    return ''
  }
  const attrs = cleanAttributes(node)
  if (VOID_TAGS.has(node.tag)) return `<${node.tag}${attrs}>`
  const nextPre = inPre || node.tag === 'pre' || node.tag === 'code'
  const body = cleanChildren(node.children, nextPre)
  return `<${node.tag}${attrs}>${body}</${node.tag}>`
}

function unwrapRedundant(node: HtmlNode): void {
  for (const child of node.children) if (isElement(child)) unwrapRedundant(child)
  const unwrapped: Array<HtmlNode | HtmlText> = []
  for (const child of node.children) {
    if (isElement(child) && (child.tag === 'div' || child.tag === 'span') && child.children.length === 1 && !Object.keys(child.attrs).some(name => SAFE_ATTRS.has(name))) {
      unwrapped.push(...child.children)
    } else unwrapped.push(child)
  }
  node.children = unwrapped
}

function normalizeCleanWhitespace(html: string): string {
  return html
    .replace(/(<\/(?:p|h[1-6]|li|blockquote|tr|table|ul|ol|section|article|main|figure|details|pre)>)/g, '$1\n')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

function renderCleanHtml(root: HtmlNode): string {
  const copy = cloneNode(root)
  unwrapRedundant(copy)
  return normalizeCleanWhitespace(copy.children.map(child => cleanNode(child)).join(''))
}

function inlineText(node: HtmlNode | HtmlText, baseUrl?: string): string {
  if ('text' in node) return node.text.replace(/\s+/g, ' ')
  if (node.tag === 'br') return '\n'
  if (node.tag === 'img') return node.attrs.alt ? `[image: ${node.attrs.alt}]` : ''
  if (node.tag === 'code') return `\`${textContent(node).replace(/`/g, '\\`')}\``
  const body = node.children.map(child => inlineText(child, baseUrl)).join('')
  if (node.tag === 'a') {
    const label = body.trim() || node.attrs.href || ''
    const href = node.attrs.href ?? ''
    if (href === '' || !safeUrl(href)) return label
    const normalizedHref = normalizedUrl(href)
    let resolved = normalizedHref
    try { resolved = baseUrl === undefined ? normalizedHref : new URL(normalizedHref, baseUrl).toString() } catch { resolved = normalizedHref }
    return `[${label}](${resolved})`
  }
  return body
}

function collapseInline(value: string): string {
  return value.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim()
}

function tableRows(table: HtmlNode): Array<{ cells: HtmlNode[]; header: boolean }> {
  const rows: Array<{ cells: HtmlNode[]; header: boolean }> = []
  walk(table, element => {
    if (element.tag !== 'tr') return
    const cells = element.children.filter(isElement).filter(child => child.tag === 'th' || child.tag === 'td')
    if (cells.length > 0) rows.push({ cells, header: cells.some(cell => cell.tag === 'th') })
  })
  return rows
}

function complexTable(table: HtmlNode): boolean {
  let complex = false
  walk(table, element => {
    if ((element.tag === 'td' || element.tag === 'th') && (element.attrs.colspan !== undefined || element.attrs.rowspan !== undefined)) complex = true
  })
  return complex
}

function markdownTable(table: HtmlNode, baseUrl?: string): string {
  if (complexTable(table)) return cleanNode(table)
  const rows = tableRows(table)
  if (rows.length === 0) return ''
  const width = Math.max(...rows.map(row => row.cells.length))
  if (width === 0) return ''
  const bodyRows = rows.map(row => row.cells.map(cell => collapseInline(cell.children.map(child => inlineText(child, baseUrl)).join('')).replace(/\|/g, '\\|').replace(/\n/g, '<br>')))
  const headerIndex = rows.findIndex(row => row.header)
  const header = headerIndex >= 0 ? bodyRows[headerIndex] : bodyRows[0]
  const data = bodyRows.filter((_row, index) => index !== (headerIndex >= 0 ? headerIndex : 0))
  const pad = (row: string[]) => Array.from({ length: width }, (_, index) => row[index] ?? '')
  const lines = [
    `| ${pad(header).join(' | ')} |`,
    `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
    ...data.map(row => `| ${pad(row).join(' | ')} |`),
  ]
  return lines.join('\n')
}

function languageForPre(node: HtmlNode): string {
  let language = ''
  walk(node, element => {
    if (language === '' && element.tag === 'code') {
      const match = /(?:^|\s)language-([a-z0-9_-]+)/i.exec(element.attrs.class ?? '')
      if (match !== null) language = match[1]
    }
  })
  return language
}

function renderList(node: HtmlNode, depth: number, baseUrl?: string): string {
  const ordered = node.tag === 'ol'
  const items = node.children.filter(isElement).filter(child => child.tag === 'li')
  const lines: string[] = []
  items.forEach((item, index) => {
    const nested: string[] = []
    const inline: string[] = []
    for (const child of item.children) {
      if (isElement(child) && (child.tag === 'ul' || child.tag === 'ol')) nested.push(renderList(child, depth + 1, baseUrl))
      else inline.push(isElement(child) ? renderInlineContainer(child, baseUrl) : inlineText(child, baseUrl))
    }
    const marker = ordered ? `${index + 1}.` : '-'
    lines.push(`${'  '.repeat(depth)}${marker} ${collapseInline(inline.join(' '))}`)
    for (const part of nested.filter(part => part !== '')) lines.push(part)
  })
  return lines.join('\n')
}

function renderInlineContainer(node: HtmlNode, baseUrl?: string): string {
  return collapseInline(node.children.map(child => inlineText(child, baseUrl)).join(''))
}

function renderBlock(node: HtmlNode | HtmlText, baseUrl: string | undefined, depth = 0): string {
  if ('text' in node) return collapseInline(node.text)
  switch (node.tag) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const level = Number(node.tag.slice(1))
      return `${'#'.repeat(level)} ${renderInlineContainer(node, baseUrl)}`
    }
    case 'p': case 'section': case 'article': case 'main': case 'figure': case 'figcaption': case 'details': case 'summary': case 'div':
      if (node.children.every(child => !isElement(child) || !BLOCK_TAGS.has(child.tag))) return renderInlineContainer(node, baseUrl)
      return node.children.map(child => renderBlock(child, baseUrl, depth)).filter(Boolean).join('\n\n')
    case 'blockquote': {
      const body = node.children.map(child => renderBlock(child, baseUrl, depth)).filter(Boolean).join('\n\n')
      return body.split('\n').map(line => `> ${line}`).join('\n')
    }
    case 'pre': {
      const body = preformattedText(node).replace(/^\n+|\n+$/g, '')
      let longestRun = 0
      for (const match of body.matchAll(/`+/g)) longestRun = Math.max(longestRun, match[0].length)
      const fence = '`'.repeat(Math.max(3, longestRun + 1))
      return `${fence}${languageForPre(node)}\n${body}\n${fence}`
    }
    case 'ul': case 'ol':
      return renderList(node, depth, baseUrl)
    case 'dl':
      return node.children.map(child => renderBlock(child, baseUrl, depth)).filter(Boolean).join('\n')
    case 'dt':
      return `**${renderInlineContainer(node, baseUrl)}**`
    case 'dd':
      return renderInlineContainer(node, baseUrl)
    case 'table':
      return markdownTable(node, baseUrl)
    case 'caption':
      return renderInlineContainer(node, baseUrl)
    case 'hr':
      return '---'
    case 'br':
      return ''
    case 'a': case 'code': case 'img':
      return collapseInline(inlineText(node, baseUrl))
    case 'time': case 'label': case 'button': case 'input': case 'select': case 'option': case 'textarea': case 'form':
      return renderInlineContainer(node, baseUrl)
    default:
      if (node.tag === 'thead' || node.tag === 'tbody' || node.tag === 'tfoot' || node.tag === 'tr' || node.tag === 'td' || node.tag === 'th') return ''
      return node.children.map(child => renderBlock(child, baseUrl, depth)).filter(Boolean).join('\n\n')
  }
}

function renderMarkdown(root: HtmlNode, baseUrl?: string): string {
  const blocks = root.children.map(child => renderBlock(child, baseUrl)).filter(block => block !== '')
  return blocks.join('\n\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function containsComplexTable(root: HtmlNode): boolean {
  let found = false
  walk(root, element => {
    if (!found && element.tag === 'table' && complexTable(element)) found = true
  })
  return found
}

function looksLikeSpaShell(rawHtml: string, visibleChars: number): boolean {
  if (rawHtml.length <= 8_192 || visibleChars >= 200) return false
  return /id=["'](?:root|app|__next|__nuxt)["']/i.test(rawHtml)
    || /<script[^>]+type=["']module["']/i.test(rawHtml)
    || /enable javascript|javascript is required/i.test(rawHtml)
}

/** Extract Markdown and semantic HTML from a raw HTML document. */
export function extractHtml(html: string, options: { selector?: string; baseUrl?: string } = {}): HtmlExtraction {
  const parsed = parseHtml(html)
  const title = findTitle(parsed)
  let selectorMatched: boolean | undefined
  let scoped: HtmlNode
  if (options.selector !== undefined && options.selector.trim() !== '') {
    const selected = selectElements(parsed, options.selector)
    selectorMatched = selected.valid && selected.matches.length > 0
    scoped = selectorMatched === true ? makeRoot(selected.matches.map(match => cloneNode(match))) : makeRoot([])
    removeChildrenWhere(scoped, unconditionalNoise)
  } else {
    const body = firstElement(parsed, 'body')
    const candidate = findMainScope(parsed) ?? body ?? parsed
    scoped = cloneNode(candidate)
    removeChildrenWhere(scoped, hiddenOrChrome)
  }
  const cleanHtml = renderCleanHtml(scoped)
  const markdown = renderMarkdown(scoped, options.baseUrl)
  const visibleChars = normalizedText(scoped).length
  return {
    markdown,
    cleanHtml,
    ...title !== undefined ? { title } : {},
    spaShell: looksLikeSpaShell(html, visibleChars),
    hasComplexTable: containsComplexTable(scoped),
    ...selectorMatched !== undefined ? { selectorMatched } : {},
    visibleChars,
  }
}
