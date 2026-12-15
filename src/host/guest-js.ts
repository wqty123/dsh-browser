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

const LOCATION_REWRITE_HINT = /\b(?:location|window)\b/u

const LOCATION_MEMBER = String.raw`assign|replace|href|protocol|hostname|host|port|pathname|search|hash|origin|toString`
const WINDOW_DESTRUCTURING = String.raw`(\b(?:var|let|const)\s*\{[^{}]*\blocation\b[^{}]*\}\s*=\s*)window\b`
const WINDOW_LOCATION_ASSIGN = String.raw`(?<![\w$.])window\s*\.\s*location\s*=(?!=)`
const WINDOW_LOCATION_MEMBER = String.raw`(?<![\w$.])window\s*\.\s*location\s*\.\s*(${LOCATION_MEMBER})\b`
const BARE_LOCATION_ASSIGN = String.raw`(?<![\w$.])location\s*=(?!=)`
const BARE_LOCATION_MEMBER = String.raw`(?<![\w$.])location\s*\.\s*(${LOCATION_MEMBER})\b`
const WINDOW_LOCATION_PATTERN = new RegExp(`${WINDOW_DESTRUCTURING}|${WINDOW_LOCATION_ASSIGN}|${WINDOW_LOCATION_MEMBER}`, 'gu')
const ALL_LOCATION_PATTERN = new RegExp(`${WINDOW_DESTRUCTURING}|${WINDOW_LOCATION_ASSIGN}|${WINDOW_LOCATION_MEMBER}|${BARE_LOCATION_ASSIGN}|${BARE_LOCATION_MEMBER}`, 'gu')

function rewriteCodeSegment(segment: string, rewriteBareLocation: boolean): string {
  if (!LOCATION_REWRITE_HINT.test(segment)) return segment
  return segment.replace(
    rewriteBareLocation ? ALL_LOCATION_PATTERN : WINDOW_LOCATION_PATTERN,
    (match, destructuring: string | undefined, windowMember: string | undefined, bareMember: string | undefined) => {
      if (destructuring !== undefined) return destructuring + '__dshGuestWindow'
      const member = windowMember ?? bareMember
      return member === undefined ? '__dshGuestLocation.href=' : '__dshGuestLocation.' + member
    },
  )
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

const CODE_TOKEN_PATTERN = /['"`\/]/gu
const CODE_INTERPOLATION_TOKEN_PATTERN = /['"`\/{}]/gu
const REGEX_TOKEN_PATTERN = /[\\\[\]\/]/gu
const TEMPLATE_TOKEN_PATTERN = /[\\`$]/gu
const LINE_END_PATTERN = /[\r\n]/gu

/**
 * Rewrite direct location uses outside string, comment, and template text.
 *
 * Template interpolation is executable code and may itself contain nested templates, so the
 * scanner tracks interpolation brace depth instead of treating a whole template as opaque text.
 * Regex literals are recognized with the usual expression-prefix heuristic; even a misclassification
 * only loses rewrite coverage because source bytes always pass through unchanged.
 */
export function rewriteJavaScriptNavigation(source: string): string {
  if (!LOCATION_REWRITE_HINT.test(source)) return source
  const parts: string[] = []
  const rewriteBareLocation = !mayShadowLocation(source)
  const interpolationDepths: number[] = []
  let state: ScanState = 'code'
  let quote = ''
  let regexClass = false
  let index = 0
  let codeStart = 0
  let plainStart = -1

  const push = (text: string): void => {
    if (text === '') return
    parts.push(text)
  }
  const emitCode = (end: number): void => {
    if (end <= codeStart) return
    push(rewriteCodeSegment(source.slice(codeStart, end), rewriteBareLocation))
    codeStart = end
  }
  const emitPlain = (end: number): void => {
    if (plainStart >= 0 && end > plainStart) push(source.slice(plainStart, end))
    plainStart = -1
  }
  const enterPlain = (nextState: ScanState, at: number): void => {
    emitCode(at)
    state = nextState
    plainStart = at
  }
  const enterCode = (at: number): void => {
    state = 'code'
    codeStart = at
  }
  const slashIsRegex = (at: number): boolean => {
    // Raw lexical context is sufficient for this heuristic: string/comment bytes are not operators
    // merely because they contain punctuation, and a miss only loses rewrite coverage.
    const context = source.slice(Math.max(0, at - 160), at)
    if (context.trimEnd() === '') return true
    if (/[(,=:\[!&|?;{}+\-*%^~<>]\s*$/u.test(context)) return true
    return /(?:^|[^\w$])(?:return|typeof|case|delete|void|throw|new|in|of|yield|await|else|do|=>)\s*$/u.test(context)
  }
  const nextOf = (pattern: RegExp, from: number): number => {
    pattern.lastIndex = from
    const match = pattern.exec(source)
    return match === null ? -1 : match.index
  }
  const nextQuoteOrEscape = (from: number): { at: number, character: string } | undefined => {
    // Never probe for an absent escape with an unbounded indexOf: on a bundle with no later
    // backslash it scans to EOF for every string and makes rewriting quadratic.
    let cursor = from
    while (cursor < source.length) {
      const close = source.indexOf(quote, cursor)
      if (close === -1) return undefined
      for (let at = cursor; at < close; at += 1) {
        if (source[at] === '\\') return { at, character: '\\' }
      }
      return { at: close, character: quote }
    }
    return undefined
  }

  while (index < source.length) {
    if (state === 'code') {
      const active = interpolationDepths.length > 0
      const at = nextOf(active ? CODE_INTERPOLATION_TOKEN_PATTERN : CODE_TOKEN_PATTERN, index)
      if (at === -1) {
        index = source.length
        break
      }
      const character = source[at]!
      const next = source[at + 1]
      if (character === '"' || character === "'" || character === '`') {
        quote = character
        enterPlain(character === '`' ? 'template' : 'string', at)
        index = at + 1
        continue
      }
      if (character === '/' && next === '/') {
        enterPlain('line-comment', at)
        index = at + 2
        continue
      }
      if (character === '/' && next === '*') {
        enterPlain('block-comment', at)
        index = at + 2
        continue
      }
      if (character === '/' && slashIsRegex(at)) {
        regexClass = false
        enterPlain('regex', at)
        index = at + 1
        continue
      }
      if (active && character === '{') {
        interpolationDepths[interpolationDepths.length - 1] = interpolationDepths[interpolationDepths.length - 1]! + 1
        index = at + 1
        continue
      }
      if (active && character === '}') {
        const depth = interpolationDepths[interpolationDepths.length - 1]!
        if (depth === 1) {
          emitCode(at)
          interpolationDepths.pop()
          state = 'template'
          plainStart = at
        } else {
          interpolationDepths[interpolationDepths.length - 1] = depth - 1
        }
        index = at + 1
        continue
      }
      index = at + 1
      continue
    }

    if ((state as ScanState) === 'string') {
      const hit = nextQuoteOrEscape(index)
      if (hit === undefined) {
        index = source.length
        break
      }
      if (hit.character === '\\') {
        index = Math.min(source.length, hit.at + 2)
        continue
      }
      index = hit.at + 1
      emitPlain(index)
      enterCode(index)
      continue
    }

    if ((state as ScanState) === 'regex') {
      const at = nextOf(REGEX_TOKEN_PATTERN, index)
      if (at === -1) {
        index = source.length
        break
      }
      const character = source[at]!
      if (character === '\\') {
        index = Math.min(source.length, at + 2)
        continue
      }
      if (character === '[') {
        regexClass = true
        index = at + 1
        continue
      }
      if (character === ']') {
        regexClass = false
        index = at + 1
        continue
      }
      if (!regexClass) {
        index = at + 1
        emitPlain(index)
        enterCode(index)
      } else index = at + 1
      continue
    }

    if ((state as ScanState) === 'template') {
      const at = nextOf(TEMPLATE_TOKEN_PATTERN, index)
      if (at === -1) {
        index = source.length
        break
      }
      const character = source[at]!
      if (character === '\\') {
        index = Math.min(source.length, at + 2)
        continue
      }
      if (character === '`') {
        index = at + 1
        emitPlain(index)
        enterCode(index)
        continue
      }
      if (character === '$' && source[at + 1] === '{') {
        index = at + 2
        emitPlain(index)
        interpolationDepths.push(1)
        enterCode(index)
        continue
      }
      index = at + 1
      continue
    }

    if ((state as ScanState) === 'line-comment') {
      const at = nextOf(LINE_END_PATTERN, index)
      if (at === -1) {
        index = source.length
        break
      }
      index = at + 1
      emitPlain(index)
      enterCode(index)
      continue
    }

    if ((state as ScanState) === 'block-comment') {
      const at = source.indexOf('*/', index)
      if (at === -1) {
        index = source.length
        break
      }
      index = at + 2
      emitPlain(index)
      enterCode(index)
      continue
    }
  }

  if (plainStart >= 0) emitPlain(source.length)
  if (state === 'code') emitCode(source.length)
  return parts.join('')
}
