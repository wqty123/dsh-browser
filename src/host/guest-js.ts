/**
 * Best-effort JavaScript navigation rewriting for proxied guest documents.
 *
 * `Location` is unforgeable in Chromium: the runtime cannot replace `location.assign`,
 * `location.replace`, or `location.href` itself. The proxy therefore rewrites direct source-level
 * uses it can see to a facade installed by the guest runtime. This intentionally is not a claim
 * that computed or dynamically loaded navigation cannot leave the proxy; it covers the ordinary
 * inline/external-script spelling used by real login and visitor-handshake pages without changing
 * string literals, comments, or template text.
 * @module dsh-builtin-browser/host/guest-js
 */

function rewriteCodeSegment(segment: string, rewriteBareLocation: boolean): string {
  const rewritten = segment
    .replace(/(?<![\w$.])window\s*\.\s*location\s*=(?!=)/gu, '__dshGuestLocation.href=')
    .replace(/(?<![\w$.])window\s*\.\s*location\s*\.\s*(assign|replace|href|protocol|hostname|host|port|pathname|search|hash|origin|toString)\b/gu, '__dshGuestLocation.$1')
  if (!rewriteBareLocation) return rewritten
  return rewritten
    .replace(/(?<![\w$.])location\s*=(?!=)/gu, '__dshGuestLocation.href=')
    .replace(/(?<![\w$.])location\s*\.\s*(assign|replace|href|protocol|hostname|host|port|pathname|search|hash|origin|toString)\b/gu, '__dshGuestLocation.$1')
}

/** Conservative lexical-binding guard: a local `location` must never be rewritten as the global object. */
function mayShadowLocation(source: string): boolean {
  return /(?:\b(?:var|let|const|function)\s+|[(,{]\s*)location(?:\s*[,)\]=:}]|\s*=>)|(?:^|[;{}]\s*)location\s*=>/u.test(source)
}

type ScanState = 'code' | 'string' | 'line-comment' | 'block-comment' | 'template'

/** Rewrite direct location navigation outside string, comment, and template text. */
export function rewriteJavaScriptNavigation(source: string): string {
  let output = ''
  let code = ''
  let state: ScanState = 'code'
  let quote = ''
  let escaped = false
  const rewriteBareLocation = !mayShadowLocation(source)
  const flushCode = (): void => {
    output += rewriteCodeSegment(code, rewriteBareLocation)
    code = ''
  }
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!
    const next = source[index + 1]
    if (state === 'code') {
      if (character === '"' || character === "'" || character === '`') {
        flushCode()
        state = character === '`' ? 'template' : 'string'
        quote = character
        escaped = false
        output += character
      } else if (character === '/' && next === '/') {
        flushCode()
        state = 'line-comment'
        output += '//'
        index += 1
      } else if (character === '/' && next === '*') {
        flushCode()
        state = 'block-comment'
        output += '/*'
        index += 1
      } else code += character
      continue
    }
    output += character
    if (state === 'line-comment') {
      if (character === '\n' || character === '\r') state = 'code'
      continue
    }
    if (state === 'block-comment') {
      if (character === '*' && next === '/') {
        output += '/'
        index += 1
        state = 'code'
      }
      continue
    }
    if (escaped) {
      escaped = false
      continue
    }
    if (character === '\\') {
      escaped = true
      continue
    }
    if ((state === 'string' && character === quote) || (state === 'template' && character === '`')) state = 'code'
  }
  flushCode()
  return output
}
