export function rewriteCss(css: string, proxy: (url: string) => string | undefined): string {
  // These patterns live inside the function because the guest runtime serializes
  // `rewriteCss.toString()` into the proxied page; no module-scope helper exists there.
  const IDENT_PATTERN = /[-\w]+/uy
  const IMPORT_PATTERN = /@import\b/iuy
  const WHITESPACE_PATTERN = /\s+/uy
  const scanner = {
    decode(value: string): string { return value.replace(/\\(?:([\da-f]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[\r\n\f])|([\s\S]))/giu,
      (_match, hex: string | undefined, newline: string | undefined, literal: string) => {
        if (hex === undefined) return newline === undefined ? literal : ''
        const point = Number.parseInt(hex, 16)
        return point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? '\ufffd' : String.fromCodePoint(point)
      }) },
    stringEnd(start: number): number {
      const quote = css[start]
      let end = start + 1
      while (end < css.length) {
        if (css[end] === '\\') { end += 2; continue }
        if (css[end++] === quote) return end
      }
      return end
    },
    replacement(raw: string): string | undefined { return proxy(this.decode(raw)) },
  }
  const functions: string[] = []
  const parts: string[] = []
  let plainStart = 0
  let position = 0
  let importing = false
  while (position < css.length) {
    const character = css[position]!
    if (character === '/' && css[position + 1] === '*') {
      const close = css.indexOf('*/', position + 2)
      position = close === -1 ? css.length : close + 2
      continue
    }
    if (character === ' ' || character === '\t' || character === '\n' || character === '\r' || character === '\f') {
      WHITESPACE_PATTERN.lastIndex = position
      const ws = WHITESPACE_PATTERN.exec(css)
      position += ws === null ? 1 : ws[0].length
      continue
    }
    if (character === '"' || character === "'") {
      const end = scanner.stringEnd(position)
      const next = css[end - 1] === character && (importing || /^(?:-webkit-)?image-set$/iu.test(functions.at(-1) ?? ''))
        ? scanner.replacement(css.slice(position + 1, end - 1)) : undefined
      if (next !== undefined) {
        if (position > plainStart) parts.push(css.slice(plainStart, position))
        parts.push(`"${next}"`)
        plainStart = end
      }
      importing = false
      position = end
      continue
    }
    if (character === '@') {
      IMPORT_PATTERN.lastIndex = position
      if (IMPORT_PATTERN.test(css)) {
        position += 7
        importing = true
        continue
      }
    }
    IDENT_PATTERN.lastIndex = position
    const identMatch = IDENT_PATTERN.exec(css)
    if (identMatch !== null) {
      const identifier = identMatch[0]
      const start = position
      position += identifier.length
      if (css[position] !== '(') { importing = false; continue }
      position++
      if (identifier.toLowerCase() !== 'url') {
        functions.push(identifier)
        importing = false
        continue
      }
      WHITESPACE_PATTERN.lastIndex = position
      const leadWs = WHITESPACE_PATTERN.exec(css)
      if (leadWs !== null) position += leadWs[0].length
      const quoted = css[position] === '"' || css[position] === "'"
      const valueStart = position
      if (quoted) position = scanner.stringEnd(position)
      else while (position < css.length && css[position] !== ')') position += css[position] === '\\' ? 2 : 1
      const valueEnd = position
      WHITESPACE_PATTERN.lastIndex = position
      const trailWs = WHITESPACE_PATTERN.exec(css)
      if (trailWs !== null) position += trailWs[0].length
      if (css[position] !== ')') { importing = false; continue }
      const raw = quoted ? css.slice(valueStart + 1, valueEnd - 1) : css.slice(valueStart, valueEnd).trim()
      const next = scanner.replacement(raw)
      position++
      if (next !== undefined) {
        if (start > plainStart) parts.push(css.slice(plainStart, start))
        parts.push(`url("${next}")`)
        plainStart = position
      }
      importing = false
      continue
    }
    if (character === ')') functions.pop()
    else if (character === '(') functions.push('')
    position++
    importing = false
  }
  if (parts.length === 0) return css
  if (plainStart < css.length) parts.push(css.slice(plainStart))
  return parts.join('')
}
