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
    .replace(/(\b(?:var|let|const)\s*\{[^{}]*\blocation\b[^{}]*\}\s*=\s*)window\b/gu, '$1__dshGuestWindow')
    .replace(/(?<![\w$.])window\s*\.\s*location\s*=(?!=)/gu, '__dshGuestLocation.href=')
    .replace(/(?<![\w$.])window\s*\.\s*location\s*\.\s*(assign|replace|href|protocol|hostname|host|port|pathname|search|hash|origin|toString)\b/gu, '__dshGuestLocation.$1')
  if (!rewriteBareLocation) return rewritten
  return rewritten
    .replace(/(?<![\w$.])location\s*=(?!=)/gu, '__dshGuestLocation.href=')
    .replace(/(?<![\w$.])location\s*\.\s*(assign|replace|href|protocol|hostname|host|port|pathname|search|hash|origin|toString)\b/gu, '__dshGuestLocation.$1')
}

/**
 * Conservative lexical-binding guard: a true local `location` binding must never be rewritten as
 * the global object. Object properties and aliased destructuring such as `{ location: alias }`
 * do not bind `location`, so they must not disable bare-global rewriting for the whole bundle.
 */
function mayShadowLocation(source: string): boolean {
  return /\b(?:var|let|const)\s+location(?![\w$])/u.test(source)
    || /\bfunction\s+location(?![\w$])\s*\(/u.test(source)
    || /\bfunction\b[^()]*\([^)]*(?<![\w$.])location(?![\w$])\s*[,)=]/u.test(source)
    || /\bfunction\b[^()]*\([^)]*(?<![\w$.])location(?![\w$])\s*=/u.test(source)
    || /\bcatch\s*\(\s*location(?![\w$])\s*\)/u.test(source)
    || /(?:^|[;{}]\s*)location\s*=>/u.test(source)
    || /\(\s*location(?![\w$])\s*\)\s*=>/u.test(source)
    || /\b(?:var|let|const)\s*\{[^{}]*\blocation(?:\s*[,}]|\s*:\s*location(?![\w$]))/u.test(source)
}

type ScanState = 'code' | 'string' | 'line-comment' | 'block-comment' | 'template' | 'regex'

function regexAllowed(code: string, output: string): boolean {
  const tail = (code.trimEnd() || output.trimEnd()).slice(-160)
  if (tail === '') return true
  if (/[(,=:\[!&|?;{}+\-*%^~<>]\s*$/u.test(tail)) return true
  return /(?:^|[^\w$])(?:return|typeof|case|delete|void|throw|new|in|of|yield|await|else|do|=>)\s*$/u.test(tail)
}

/**
 * Rewrite direct location uses outside string, comment, and template text.
 *
 * Template interpolation is executable code and may itself contain nested templates, so the
 * scanner tracks interpolation brace depth instead of treating a whole template as opaque text.
 * Regex literals are recognized with the usual expression-prefix heuristic; even a misclassification
 * only loses rewrite coverage because source bytes always pass through unchanged.
 */
export function rewriteJavaScriptNavigation(source: string): string {
  let output = ''
  let code = ''
  let state: ScanState = 'code'
  let quote = ''
  let escaped = false
  let regexClass = false
  const interpolationDepths: number[] = []
  const rewriteBareLocation = !mayShadowLocation(source)
  const flushCode = (): void => {
    output += rewriteCodeSegment(code, rewriteBareLocation)
    code = ''
  }
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!
    const next = source[index + 1]
    if (state === 'code') {
      const interpolationDepth = interpolationDepths[interpolationDepths.length - 1]
      if (character === '}' && interpolationDepth !== undefined) {
        if (interpolationDepth === 1) {
          flushCode()
          interpolationDepths.pop()
          output += character
          state = 'template'
          escaped = false
        } else {
          interpolationDepths[interpolationDepths.length - 1] = interpolationDepth - 1
          code += character
        }
        continue
      }
      if (character === '{' && interpolationDepth !== undefined) {
        interpolationDepths[interpolationDepths.length - 1] = interpolationDepth + 1
        code += character
        continue
      }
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
      } else if (character === '/' && regexAllowed(code, output)) {
        flushCode()
        state = 'regex'
        escaped = false
        regexClass = false
        output += character
      } else code += character
      continue
    }
    if (state === 'regex') {
      output += character
      if (escaped) {
        escaped = false
        continue
      }
      if (character === '\\') {
        escaped = true
        continue
      }
      if (character === '[') {
        regexClass = true
        continue
      }
      if (character === ']') {
        regexClass = false
        continue
      }
      if (character === '/' && !regexClass) state = 'code'
      continue
    }
    if (state === 'template') {
      if (escaped) {
        output += character
        escaped = false
        continue
      }
      if (character === '\\') {
        output += character
        escaped = true
        continue
      }
      if (character === '`') {
        output += character
        state = 'code'
        continue
      }
      if (character === '$' && next === '{') {
        output += '${'
        index += 1
        interpolationDepths.push(1)
        state = 'code'
        continue
      }
      output += character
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
    if (state === 'string' && character === quote) state = 'code'
  }
  flushCode()
  return output
}
