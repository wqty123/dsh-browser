import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const roots = ['src', 'tests', 'scripts', 'tools']
const extensions = new Set(['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx'])
const failures = []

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
    const lines = readFileSync(path, 'utf8').split('\n')
    lines.forEach((line, index) => {
      const at = `${path}:${index + 1}`
      if (/[ \t]+$/u.test(line)) failures.push(`${at}: trailing whitespace`)
      if (/^(<{7}|={7}|>{7})(?:\s|$)/u.test(line)) failures.push(`${at}: unresolved merge-conflict marker`)
      const debuggerPattern = new RegExp('(^|[^\\w])' + 'debugger' + ';')
      if (debuggerPattern.test(line)) failures.push(`${at}: debugger statement`)
    })
  }
}

if (failures.length > 0) {
  console.error(`[lint] ${failures.length} violation(s):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log('[lint] ok')
