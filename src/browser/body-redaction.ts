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
  if (/(apikey|accesskey|privatekey|authkey|clientkey|encryptionkey|signingkey|sessionid|password|passwd|passphrase|token|secret|authorization|cookie|credential|bearer|signature|jwt|csrf)/.test(normalized)) return true
  const words = raw
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  const has = (word: string) => words.includes(word)
  if (['password', 'passwd', 'passphrase', 'token', 'secret', 'authorization', 'cookie', 'credential', 'bearer', 'signature', 'jwt', 'csrf'].some(has)) return true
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

function redactFormLikeCredentials(text: string): string {
  const structuralJson = /^\s*[[{]/.test(text)
  const assignment = /(^|[?&#\s;])([^=&#\s;,'"\[\]{}]+)=/g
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
          if (char === quote || /[&;#\s]/.test(char)) break
          finish += 1
          continue
        }
        if (/\s/.test(char) || '&;#`'.includes(char)) break
        if (structuralJson && ',}]'.includes(char)) break
        if (finish === start && (char === '"' || char === "'" || char === '[' || char === '{')) {
          finish = enclosedEnd(text, finish)
          continue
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

function redactXmlLikeCredentials(text: string): string {
  const element = /(<([A-Za-z0-9_:-]+)(?:\s[^>]*)?>)([\s\S]*?)(<\/\2>)/gi
  let out = ''
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = element.exec(text)) !== null) {
    const key = match[2]
    if (!sensitiveBodyKey(key)) {
      element.lastIndex = match.index + 1
      continue
    }
    out += text.slice(copied, match.index) + match[1] + '[redacted]' + match[4]
    copied = match.index + match[0].length
    element.lastIndex = copied
  }
  return out + text.slice(copied)
}

function redactTextOnly(text: string): string {
  return redactXmlLikeCredentials(redactFormLikeCredentials(redactMultipartCredentials(text)))
    .replace(/(^|[\r\n])([A-Za-z0-9_-]+)(\s*:\s*)[^\r\n]*/g, (whole: string, lineStart: string, key: string, separator: string) => sensitiveBodyKey(key) ? `${lineStart}${key}${separator}[redacted]` : whole)
    .replace(/(bearer(?:\s|\\u00(?:20|09|0a|0d))+)[a-z0-9._~+/-]+/gi, '$1[redacted]')
}

function redactJsonLikeKeys(text: string): string {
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
    if (text[colon] !== ':') { at = end; continue }
    let key = text.slice(at + 1, Math.max(at + 1, end - 1))
    if (text[at] === '"') try { key = JSON.parse(text.slice(at, end)) as string } catch { /* use the raw key */ }
    if (!sensitiveBodyKey(key)) { at = end; continue }
    const start = skipSpace(colon + 1)
    const finish = valueEnd(start)
    out += text.slice(copied, start) + '"[redacted]"'
    copied = finish
    at = finish
  }
  return out + text.slice(copied)
}

/** Redact credential material in JSON, form-encoded, and header-like text bodies. */
export function redactBodyText(value: unknown): string {
  return redactJsonLikeKeys(redactTextOnly(String(value == null ? '' : value)))
}

/** Page-probe source for the same implementation, assembled after TypeScript compilation. */
export const BODY_REDACTION_SOURCE = [
  sensitiveBodyKey.toString(),
  decodedFormKey.toString(),
  enclosedEnd.toString(),
  redactMultipartCredentials.toString(),
  redactFormLikeCredentials.toString(),
  redactXmlLikeCredentials.toString(),
  redactTextOnly.toString(),
  redactJsonLikeKeys.toString(),
  redactBodyText.toString(),
].join('\n')
