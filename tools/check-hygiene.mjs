#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const largeFileRoots = ['src', 'tests', 'scripts', 'tools']
const languageRoots = ['src', 'tests', 'scripts', 'tools', 'assets', 'desktop-bridge', 'browser-extension', 'dev-docs', 'skills']
const rootLanguageDocuments = ['README.md', 'README.en.md', 'README.zh.md', 'CHANGELOG.md']
const sourceExtensions = new Set(['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js', '.jsx'])
const languageExtensions = new Set([...sourceExtensions, '.css', '.md', '.html'])
const endUserDocs = new Set(JSON.parse(readFileSync(new URL('../docs/end-user-docs.json', import.meta.url), 'utf8')))
const baseline = JSON.parse(readFileSync(new URL('./hygiene-baseline.json', import.meta.url), 'utf8'))
const failures = []

function extension(path) {
  const index = path.lastIndexOf('.')
  return index === -1 ? '' : path.slice(index)
}

function normalize(path) {
  return path.replaceAll('\\', '/')
}

function walk(directory, files = []) {
  let entries
  try { entries = readdirSync(directory) } catch { return files }
  for (const entry of entries) {
    const path = join(directory, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) walk(path, files)
    else if (stat.isFile()) files.push(normalize(path))
  }
  return files
}

function cjkCount(text) {
  let count = 0
  for (const char of text) {
    const code = char.codePointAt(0)
    if (code >= 0x4e00 && code <= 0x9fff) count += 1
  }
  return count
}

const largeFiles = largeFileRoots.flatMap(root => walk(root)).filter(path => sourceExtensions.has(extension(path)))
for (const path of largeFiles) {
  const text = readFileSync(path, 'utf8')
  const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  const allowedLines = baseline.largeFiles[path]
  if (lines > 1000 && allowedLines === undefined) failures.push(`${path}: new source/test file exceeds 1000 lines (${lines})`)
  if (allowedLines !== undefined && lines > allowedLines) failures.push(`${path}: legacy large file grew from ${allowedLines} to ${lines} lines`)
}

const languageFiles = new Set(languageRoots.flatMap(root => walk(root)).filter(path => languageExtensions.has(extension(path))))
for (const path of rootLanguageDocuments.filter(path => existsSync(path))) languageFiles.add(path)
for (const path of [...languageFiles].sort()) {
  const text = readFileSync(path, 'utf8')
  const cjk = cjkCount(text)
  const allowedCjk = baseline.cjkFiles[path]
  if (cjk > 0 && allowedCjk === undefined) failures.push(`${path}: new source/test file contains non-English CJK text (${cjk} characters)`)
  if (allowedCjk !== undefined && cjk > allowedCjk) failures.push(`${path}: CJK text grew from ${allowedCjk} to ${cjk} characters`)
}

for (const path of walk('docs').filter(path => path.endsWith('.md'))) {
  const text = readFileSync(path, 'utf8')
  const cjk = cjkCount(text)
  const allowedCjk = baseline.cjkFiles[path]
  if (cjk > 0 && allowedCjk === undefined) failures.push(`${path}: new documentation contains non-English CJK text (${cjk} characters)`)
  if (allowedCjk !== undefined && cjk > allowedCjk) failures.push(`${path}: CJK documentation text grew from ${allowedCjk} to ${cjk} characters`)
  if (!endUserDocs.has(path) && !baseline.internalDocs.includes(path)) {
    failures.push(`${path}: new documentation is neither registered as end-user documentation nor part of the legacy internal-docs baseline`)
  }
}

if (failures.length > 0) {
  console.error(`[hygiene] ${failures.length} violation(s):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`[hygiene] ok: no new large-file, language, or docs violations; legacy baselines: ${Object.keys(baseline.largeFiles).length} large files, ${Object.keys(baseline.cjkFiles).length} files with CJK text, ${baseline.internalDocs.length} internal docs`)
