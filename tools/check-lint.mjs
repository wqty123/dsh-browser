import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const roots = ['src', 'tests', 'scripts', 'tools']
const extensions = new Set(['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx'])
const failures = []
const ts = await import('typescript').then(module => module.default ?? module, () => undefined)

function maskNonCode(text) {
  const out = [...text]
  let state = 'code'
  let quote = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    const next = text[index + 1]
    if (state === 'line') {
      if (char === '\n') state = 'code'
      else out[index] = ' '
      continue
    }
    if (state === 'block') {
      if (char === '*' && next === '/') {
        out[index] = ' '
        out[index + 1] = ' '
        index += 1
        state = 'code'
      } else if (char !== '\n') out[index] = ' '
      continue
    }
    if (state === 'string') {
      if (char === '\\') {
        out[index] = ' '
        if (next !== '\n') out[index + 1] = ' '
        index += 1
      } else if (char === quote) {
        out[index] = ' '
        state = 'code'
      } else if (char !== '\n') out[index] = ' '
      continue
    }
    if (char === '/' && next === '/') {
      out[index] = ' '
      out[index + 1] = ' '
      index += 1
      state = 'line'
    } else if (char === '/' && next === '*') {
      out[index] = ' '
      out[index + 1] = ' '
      index += 1
      state = 'block'
    } else if (char === "'" || char === '"' || char === '`') {
      out[index] = ' '
      quote = char
      state = 'string'
    }
  }
  return out.join('')
}

function scriptKind(path) {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (path.endsWith('.ts') || path.endsWith('.mts') || path.endsWith('.cts')) return ts.ScriptKind.TS
  return ts.ScriptKind.JS
}

function hasDebuggerStatement(path, text) {
  if (ts === undefined) return /(^|[^\w$.])debugger\s*;/u.test(maskNonCode(text))
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path))
  let found = false
  const visit = node => {
    if (node.kind === ts.SyntaxKind.DebuggerStatement) found = true
    if (!found) ts.forEachChild(node, visit)
  }
  visit(source)
  return found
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
