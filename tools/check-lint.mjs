import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const roots = ['src', 'tests', 'scripts', 'tools']
const extensions = new Set(['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx'])
const failures = []

function maskNonCode(text) {
  const out = [...text]
  const templateExpressions = []
  let state = 'code'
  let quote = ''
  const blank = index => { if (out[index] !== '\n') out[index] = ' ' }
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    const next = text[index + 1]
    if (state === 'line-comment') {
      if (char === '\n') state = 'code'
      else blank(index)
      continue
    }
    if (state === 'block-comment') {
      blank(index)
      if (char === '*' && next === '/') {
        blank(index + 1)
        index += 1
        state = 'code'
      }
      continue
    }
    if (state === 'string') {
      blank(index)
      if (char === '\\') {
        blank(index + 1)
        index += 1
      } else if (char === quote) state = 'code'
      continue
    }
    if (state === 'template') {
      blank(index)
      if (char === '\\') {
        blank(index + 1)
        index += 1
      } else if (char === '`') state = 'code'
      else if (char === '$' && next === '{') {
        blank(index + 1)
        index += 1
        templateExpressions.push(0)
        state = 'code'
      }
      continue
    }
    if (templateExpressions.length > 0) {
      if (char === '{') templateExpressions[templateExpressions.length - 1] += 1
      else if (char === '}') {
        const depth = templateExpressions[templateExpressions.length - 1]
        if (depth === 0) {
          templateExpressions.pop()
          blank(index)
          state = 'template'
          continue
        }
        templateExpressions[templateExpressions.length - 1] = depth - 1
      }
    }
    if (char === '/' && next === '/') {
      blank(index)
      blank(index + 1)
      index += 1
      state = 'line-comment'
    } else if (char === '/' && next === '*') {
      blank(index)
      blank(index + 1)
      index += 1
      state = 'block-comment'
    } else if (char === "'" || char === '"') {
      blank(index)
      quote = char
      state = 'string'
    } else if (char === '`') {
      blank(index)
      state = 'template'
    }
  }
  return out.join('')
}

function hasDebuggerStatement(path, text) {
  return /(^|[^\w$.])debugger\s*;/u.test(maskNonCode(text))
}

function filesIn(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'fixtures' && dir === 'tests') continue
    const path = join(dir, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) out.push(...filesIn(path))
    else if (extensions.has(path.slice(path.lastIndexOf('.')))) out.push(path)
  }
  return out
}

for (const root of roots) {
  for (const path of filesIn(root)) {
    const text = readFileSync(path, 'utf8')
    const lines = text.split('\n')
    if (hasDebuggerStatement(path, text)) failures.push(`${path}: debugger statement`)
    lines.forEach((line, index) => {
      const at = `${path}:${index + 1}`
      if (/[ \t]+\r?$/u.test(line)) failures.push(`${at}: trailing whitespace`)
      if (/^(<{7}|={7}|>{7})(?:\s|$)/u.test(line)) failures.push(`${at}: unresolved merge-conflict marker`)
    })
  }
}

if (failures.length > 0) {
  console.error(`[lint] ${failures.length} violation(s):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log('[lint] ok')
