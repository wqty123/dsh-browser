/**
 * Credential redaction for captured request/response bodies.
 *
 * These functions are intentionally self-contained: their compiled source is also embedded in the
 * page probe, so the host-side tool boundary and the in-page capture path use the same rules.
 * @module dsh-browser/browser/body-redaction
 */

/** Whether a serialized object/form key names credential material, matching camel/snake/kebab variants. */
export function sensitiveBodyKey(key: unknown): boolean {
  const raw = String(key || '')
  const normalized = raw.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (normalized === '') return false
  if (normalized === 'key' || normalized === 'auth' || normalized === 'session') return true
  if (/(required|timeout|length|count|expiry|expiration|seconds|minutes|enabled|visible|visibility|policy|hint)$/.test(normalized)) return false
  if (/((api|access|private|auth|client|encryption|signing|session|jwt|csrf|xsrf)(key|token|secret)|(id|refresh|bearer)token|sessionid)/.test(normalized)) return true
  const words = raw
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/([a-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([a-z])/g, '$1 $2')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  const has = (word: string) => words.includes(word)
  if (['password', 'passwd', 'passphrase', 'token', 'secret', 'authorization', 'cookie', 'cookies', 'credential', 'credentials', 'bearer', 'signature', 'jwt', 'csrf'].some(has)) return true
  if (has('session') && ['id', 'token', 'key', 'secret', 'cookie'].some(has)) return true
  const keyAt = words.lastIndexOf('key')
  return keyAt > 0 && words.slice(0, keyAt).some(word => ['api', 'access', 'private', 'auth', 'client', 'encryption', 'signing', 'session'].includes(word))
}

function decodedFormKey(key: string): string {
  try { return decodeURIComponent(key.replace(/\+/g, ' ')) } catch { return key }
}

function enclosedEnd(text: string, start: number): number {
  const open = text[start]
  if (open === '"' || open === "'") {
    let at = start + 1
    while (at < text.length) {
      if (text[at] === '\\') at += 2
      else if (text[at] === open) return at + 1
      else at += 1
    }
    return text.length
  }
  const stack = [open === '[' ? ']' : '}']
  let quote = ''
  let escaped = false
  let at = start + 1
  while (at < text.length) {
    const char = text[at]
    if (quote !== '') {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = ''
      at += 1
      continue
    }
    if (char === '"' || char === "'") quote = char
    else if (char === '[') stack.push(']')
    else if (char === '{') stack.push('}')
    else if (char === stack[stack.length - 1]) {
      stack.pop()
      if (stack.length === 0) return at + 1
    }
    at += 1
  }
  return text.length
}

function redactMultipartCredentials(text: string): string {
  const boundaryMatch = /^--[^\r\n]+/m.exec(text)
  if (!boundaryMatch) return text
  const boundary = boundaryMatch[0]
  const lines: string[] = text.match(/[^\r\n]*(?:\r\n|\r|\n)/g) || []
  const consumed = lines.join('').length
  if (consumed < text.length) lines.push(text.slice(consumed))
  let out = ''
  let redactingHeaders = false
  let redactingBody = false
  let wroteBody = false
  for (const line of lines) {
    const bare = line.replace(/(\r\n|\r|\n)$/, '')
    if (bare.startsWith(boundary)) {
      redactingHeaders = false
      redactingBody = false
      wroteBody = false
      out += line
      continue
    }
    if (/^content-disposition\s*:/i.test(bare)) {
      const name = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i.exec(bare)
      const field = name ? (name[1] || name[2] || name[3] || '') : ''
      redactingHeaders = sensitiveBodyKey(decodedFormKey(field))
      redactingBody = false
      wroteBody = false
      out += line
      continue
    }
    if (redactingHeaders) {
      out += line
      if (bare === '') {
        redactingHeaders = false
        redactingBody = true
      }
      continue
    }
    if (redactingBody) {
      if (!wroteBody) {
        const ending = /(\r\n|\r|\n)$/.exec(line)
        out += '[redacted]' + (ending ? ending[0] : '')
        wroteBody = true
      }
      continue
    }
    out += line
  }
  return out
}

function markupContexts(text: string): boolean[] {
  const contexts = new Array<boolean>(text.length + 1).fill(false)
  let at = 0
  while (at < text.length) {
    const start = text.indexOf('<', at)
    if (start === -1) break
    if (!/[A-Za-z/!]/.test(text[start + 1] || '')) { at = start + 1; continue }
    let quote = ''
    let end = start + 1
    while (end < text.length) {
      const char = text[end]
      if (quote !== '') {
        if (char === quote) quote = ''
      } else if (char === '"' || char === "'") quote = char
      else if (char === '>') break
      end += 1
    }
    if (end >= text.length) break
    const finish = end + 1
    for (let index = start; index < finish; index += 1) contexts[index] = true
    at = finish
  }
  return contexts
}

function redactFormLikeCredentials(text: string): string {
  const structuralJson = /^\s*[[{]/.test(text)
  const assignment = /(^|[?&#\s;])([^=&#\s;,'"\[\]{}]+)=/g
  const markup = markupContexts(text)
  const quoteContexts = new Array(text.length + 1)
  let contextQuote = ''
  let contextEscaped = false
  for (let at = 0; at <= text.length; at += 1) {
    quoteContexts[at] = contextQuote
    if (at === text.length) break
    const char = text[at]
    if (contextQuote !== '') {
      if (contextEscaped) contextEscaped = false
      else if (char === '\\') contextEscaped = true
      else if (char === contextQuote) contextQuote = ''
    } else if ((char === '"' || char === "'") && (at === 0 || /\s/.test(text[at - 1]) || '{[(:,?&#;='.includes(text[at - 1]))) contextQuote = char
  }
  let out = ''
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = assignment.exec(text)) !== null) {
    const keyAt = match.index + match[1].length
    if (markup[keyAt]) {
      assignment.lastIndex = keyAt + 1
      continue
    }
    const key = match[2]
    if (!sensitiveBodyKey(decodedFormKey(key))) continue
    const start = match.index + match[0].length
    const quote = quoteContexts[start]
    let finish = start
    if (text.slice(start, start + 10) === '[redacted]') finish = start + 10
    else {
      let escaped = false
      while (finish < text.length) {
        const char = text[finish]
        if (quote !== '') {
          if (escaped) { escaped = false; finish += 1; continue }
          if (char === '\\') { escaped = true; finish += 1; continue }
          if (char === quote || /[&;]/.test(char)) break
          finish += 1
          continue
        }
        if ('&;`'.includes(char)) break
        if (structuralJson && ',}]'.includes(char)) break
        if ((finish === start && (char === '"' || char === "'")) || char === '[' || char === '{') {
          const enclosed = enclosedEnd(text, finish)
          const close = char === '[' ? ']' : char === '{' ? '}' : char
          if (enclosed < text.length || text[enclosed - 1] === close) {
            finish = enclosed
            continue
          }
          if (!/[&;]/.test(text.slice(finish + 1))) {
            finish = text.length
            continue
          }
        }
        finish += 1
      }
    }
    out += text.slice(copied, start) + '[redacted]'
    copied = finish
    assignment.lastIndex = finish
  }
  return out + text.slice(copied)
}

function redactXmlLikeCredentials(text: string, depth = 0): string {
  const frames: Array<{ key: string; lower: string; contentStart: number; sensitive: boolean }> = []
  const ranges: Array<{ start: number; end: number; replacement?: string }> = []
  const voidTags = ['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']
  let at = 0
  while (at < text.length) {
    const tagStart = text.indexOf('<', at)
    if (tagStart === -1) break
    if (text.startsWith('<!--', tagStart)) {
      const endComment = text.indexOf('-->', tagStart + 4)
      const contentEnd = endComment === -1 ? text.length : endComment
      const redactedComment = redactBodyText(text.slice(tagStart + 4, contentEnd), depth + 1)
      if (redactedComment !== text.slice(tagStart + 4, contentEnd)) ranges.push({ start: tagStart + 4, end: contentEnd, replacement: redactedComment })
      at = endComment === -1 ? text.length : endComment + 3
      continue
    }
    if (text.startsWith('<![CDATA[', tagStart)) {
      const endData = text.indexOf(']]>', tagStart + 9)
      const contentEnd = endData === -1 ? text.length : endData
      const redactedData = redactBodyText(text.slice(tagStart + 9, contentEnd), depth + 1)
      if (redactedData !== text.slice(tagStart + 9, contentEnd)) ranges.push({ start: tagStart + 9, end: contentEnd, replacement: redactedData })
      at = endData === -1 ? text.length : endData + 3
      continue
    }
    let cursor = tagStart + 1
    const closing = text[cursor] === '/'
    if (closing) cursor += 1
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1
    const nameStart = cursor
    while (cursor < text.length && /[A-Za-z0-9_:-]/.test(text[cursor])) cursor += 1
    if (cursor === nameStart) { at = tagStart + 1; continue }
    const key = text.slice(nameStart, cursor)
    let quote = ''
    let end = cursor
    while (end < text.length) {
      const char = text[end]
      if (quote !== '') {
        if (char === quote) quote = ''
      } else {
        if (char === '"' || char === "'") quote = char
        else if (char === '>') break
      }
      end += 1
    }
    if (end >= text.length) break
    const lower = key.toLowerCase()
    const attributes: Array<{ key: string; value: string; start: number; end: number }> = []
    let credentialField = false
    if (!closing) {
      let attrAt = cursor
      while (attrAt < end) {
        while (attrAt < end && /\s/.test(text[attrAt])) attrAt += 1
        if (attrAt >= end || text[attrAt] === '/') break
        const attrStart = attrAt
        while (attrAt < end && /[A-Za-z0-9_:-]/.test(text[attrAt])) attrAt += 1
        const attrKey = text.slice(attrStart, attrAt)
        while (attrAt < end && /\s/.test(text[attrAt])) attrAt += 1
        if (attrKey === '' || text[attrAt] !== '=') {
          while (attrAt < end && !/\s/.test(text[attrAt]) && text[attrAt] !== '/') attrAt += 1
          continue
        }
        attrAt += 1
        while (attrAt < end && /\s/.test(text[attrAt])) attrAt += 1
        let valueEndAt = attrAt
        let value = ''
        if (text[attrAt] === '"' || text[attrAt] === "'") {
          const attrQuote = text[attrAt]
          const valueStart = attrAt + 1
          valueEndAt = text.indexOf(attrQuote, valueStart)
          if (valueEndAt === -1 || valueEndAt > end) break
          value = text.slice(valueStart, valueEndAt)
          attributes.push({ key: attrKey, value, start: valueStart, end: valueEndAt })
          attrAt = valueEndAt + 1
        } else {
          const valueStart = attrAt
          while (valueEndAt < end && !/\s/.test(text[valueEndAt])) valueEndAt += 1
          value = text.slice(valueStart, valueEndAt)
          attributes.push({ key: attrKey, value, start: valueStart, end: valueEndAt })
          attrAt = valueEndAt
        }
      }
      credentialField = ['input', 'textarea', 'select'].includes(lower) && attributes.some((attribute) => {
        const attributeKey = attribute.key.toLowerCase()
        return (attributeKey === 'type' && attribute.value.toLowerCase() === 'password')
          || (['name', 'id', 'autocomplete'].includes(attributeKey) && sensitiveBodyKey(attribute.value))
      })
      for (const attribute of attributes) {
        if (sensitiveBodyKey(attribute.key) || (credentialField && attribute.key.toLowerCase() === 'value')) {
          ranges.push({ start: attribute.start, end: attribute.end })
          continue
        }
        const redactedValue = redactBodyText(attribute.value, depth + 1)
        if (redactedValue !== attribute.value) ranges.push({ start: attribute.start, end: attribute.end, replacement: redactedValue })
      }
    }
    if (closing) {
      for (let frameAt = frames.length - 1; frameAt >= 0; frameAt -= 1) {
        if (frames[frameAt].lower !== lower) continue
        for (let nested = frameAt; nested < frames.length; nested += 1) {
          if (frames[nested].sensitive) ranges.push({ start: frames[nested].contentStart, end: tagStart })
        }
        frames.length = frameAt
        break
      }
    } else {
      let beforeEnd = end - 1
      while (beforeEnd > cursor && /\s/.test(text[beforeEnd])) beforeEnd -= 1
      if (text[beforeEnd] !== '/' && !voidTags.includes(lower)) frames.push({ key, lower, contentStart: end + 1, sensitive: sensitiveBodyKey(key) || credentialField })
    }
    at = end + 1
  }
  for (const frame of frames) {
    if (frame.sensitive) ranges.push({ start: frame.contentStart, end: text.length })
  }
  if (ranges.length === 0) return text
  ranges.sort((left, right) => left.start - right.start || right.end - left.end)
  let out = ''
  let copied = 0
  for (const range of ranges) {
    if (range.start < copied || range.end < range.start) continue
    out += text.slice(copied, range.start) + (range.replacement || '[redacted]')
    copied = range.end
  }
  return out + text.slice(copied)
}

function redactHeaderLikeCredentials(text: string): string {
  const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) || []
  let out = ''
  let at = 0
  while (at < lines.length) {
    const line = lines[at]
    const bare = line.replace(/(\r\n|\r|\n)$/, '')
    const field = /^([ \t]*)([A-Za-z0-9_-]+)([ \t]*:[ \t]*)/.exec(bare)
    if (!field || !sensitiveBodyKey(field[2])) {
      out += line
      at += 1
      continue
    }
    out += field[1] + field[2] + field[3] + '[redacted]' + line.slice(bare.length)
    const indent = field[1].length
    const inlineValue = bare.slice(field[0].length).trim()
    const multiline = inlineValue === '' || /^[|>][+-]?\d*$/.test(inlineValue)
    let blank = false
    at += 1
    while (at < lines.length) {
      const continuation = lines[at].replace(/(\r\n|\r|\n)$/, '')
      if (continuation === '') {
        out += lines[at]
        blank = true
        at += 1
        continue
      }
      const continuationIndent = (/^[ \t]*/.exec(continuation) || [''])[0].length
      if (continuationIndent <= indent || (blank && !multiline)) break
      at += 1
    }
  }
  return out
}

function redactTextOnly(text: string, depth = 0): string {
  return redactHeaderLikeCredentials(redactXmlLikeCredentials(redactFormLikeCredentials(redactMultipartCredentials(text)), depth))
    .replace(/(bearer(?:\s|\\u00(?:20|09|0a|0d))+)[a-z0-9._~+/-]+=*/gi, '$1[redacted]')
}

function redactJsonLikeKeys(text: string, depth = 0): string {
  const quotedEnd = (start: number): number => {
    const quote = text[start]
    let at = start + 1
    while (at < text.length) {
      if (text[at] === '\\') at += 2
      else if (text[at] === quote) return at + 1
      else at += 1
    }
    return text.length
  }
  const skipSpace = (start: number): number => {
    let at = start
    while (at < text.length && /\s/.test(text[at])) at += 1
    return at
  }
  const valueEnd = (start: number): number => {
    if (text[start] === '"' || text[start] === "'") return quotedEnd(start)
    if (text[start] === '{' || text[start] === '[') {
      let depth = 0
      let at = start
      while (at < text.length) {
        if (text[at] === '"' || text[at] === "'") { at = quotedEnd(at); continue }
        if (text[at] === '{' || text[at] === '[') depth += 1
        else if (text[at] === '}' || text[at] === ']') {
          depth -= 1
          if (depth <= 0) return at + 1
        }
        at += 1
      }
      return text.length
    }
    let at = start
    while (at < text.length && !',}]'.includes(text[at])) at += 1
    return at
  }
  let out = ''
  let copied = 0
  let at = 0
  while (at < text.length) {
    if (text[at] !== '"' && text[at] !== "'") { at += 1; continue }
    const end = quotedEnd(at)
    const colon = skipSpace(end)
    if (text[colon] !== ':') {
      if (depth < 8) {
        let scalar = text.slice(at + 1, Math.max(at + 1, end - 1))
        if (text[at] === '"') {
          try { scalar = JSON.parse(text.slice(at, end)) as string } catch { /* scan the truncated raw string */ }
        }
        const redactedScalar = redactBodyText(scalar, depth + 1)
        if (scalar !== '' && redactedScalar !== scalar) {
          out += text.slice(copied, at) + JSON.stringify(redactedScalar)
          copied = end
        }
      }
      at = end
      continue
    }
    let key = text.slice(at + 1, Math.max(at + 1, end - 1))
    if (text[at] === '"') try { key = JSON.parse(text.slice(at, end)) as string } catch { /* use the raw key */ }
    if (depth < 8) {
      const redactedKey = redactBodyText(key, depth + 1)
      if (redactedKey !== key) {
        out += text.slice(copied, at) + JSON.stringify(redactedKey)
        copied = end
      }
    }
    const start = skipSpace(colon + 1)
    const finish = valueEnd(start)
    if (!sensitiveBodyKey(key)) {
      let replacedNested = false
      if (depth < 8 && (text[start] === '"' || text[start] === "'") && finish > start + 1) {
        let nested = text.slice(start + 1, finish - 1)
        if (text[start] === '"') {
          try { nested = JSON.parse(text.slice(start, finish)) as string } catch { /* scan the truncated raw string */ }
        }
        const redactedNested = redactBodyText(nested, depth + 1)
        if (nested !== '' && redactedNested !== nested) {
          out += text.slice(copied, start) + JSON.stringify(redactedNested)
          copied = finish
          replacedNested = true
        }
      }
      at = replacedNested ? finish : end
      continue
    }
    out += text.slice(copied, start) + (text[start] === "'" ? "'[redacted]'" : '"[redacted]"')
    copied = finish
    at = finish
  }
  return out + text.slice(copied)
}

/** Redact credential material in JSON, form-encoded, and header-like text bodies. */
export function redactBodyText(value: unknown, depth = 0): string {
  const text = String(value == null ? '' : value)
  if (depth >= 8) return '[redacted]'
  if (/^\s*[[{]/.test(text)) {
    try {
      JSON.parse(text)
      return redactJsonLikeKeys(text, depth)
    } catch {
      return redactJsonLikeKeys(redactTextOnly(text, depth), depth)
    }
  }
  return redactJsonLikeKeys(redactTextOnly(text, depth), depth)
}

/** Page-probe source for the same implementation, assembled after TypeScript compilation. */
export const BODY_REDACTION_SOURCE = [
  sensitiveBodyKey.toString(),
  decodedFormKey.toString(),
  enclosedEnd.toString(),
  markupContexts.toString(),
  redactMultipartCredentials.toString(),
  redactFormLikeCredentials.toString(),
  redactXmlLikeCredentials.toString(),
  redactHeaderLikeCredentials.toString(),
  redactTextOnly.toString(),
  redactJsonLikeKeys.toString(),
  redactBodyText.toString(),
].join('\n')
