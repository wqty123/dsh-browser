#!/usr/bin/env node
/**
 * Prepare a clean upstream submission series from the pinned host source patches.
 * The checked-in gzipped patches remain byte-stable fixtures; this command validates them against
 * manifest.json, rewrites only the format-patch numbering, and writes uncompressed patches plus
 * machine-readable retirement metadata for the upstream sidebar API proposal.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const root = fileURLToPath(new URL('../dsh-host-patch/sources/', import.meta.url))

/** Proposal level owned by each position in the current patch series. */
const CAPABILITY_LEVELS = {
  1: 'L1', 2: 'L1', 3: 'L1', 4: 'L3', 5: 'L1', 6: 'L3', 7: 'L2', 8: 'L4', 9: 'L4', 10: 'L1',
  11: 'L2', 12: 'L2', 13: 'L2', 14: 'L2', 15: 'L2', 16: 'L2', 17: 'L2', 18: 'L3', 19: 'L5',
  20: 'L1', 21: 'L3', 22: 'L2',
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function renumber(raw, index, total) {
  const text = raw.toString()
  const match = text.match(/^Subject: \[PATCH[^\n]*$/mu)
  if (match === null) throw new Error('missing format-patch subject')
  const subject = match[0]
  const rewritten = subject.replace(/^Subject: \[PATCH[^\]]*\]/, `Subject: [PATCH ${String(index).padStart(2, '0')}/${total}]`)
  return text.slice(0, match.index) + rewritten + text.slice((match.index ?? 0) + subject.length)
}

function completeSubject(text) {
  const lines = text.split('\n')
  const start = lines.findIndex(line => line.startsWith('Subject: '))
  if (start === -1) return undefined
  let subject = lines[start].replace(/^Subject: \[PATCH[^\]]*\] ?/, '')
  for (let index = start + 1; index < lines.length && lines[index].startsWith(' '); index++) {
    subject += ` ${lines[index].trim()}`
  }
  return subject
}

export function prepareUpstreamSeries(release = 'main', output) {
  if (output === undefined) throw new Error('usage: node tools/prepare-upstream-patch-series.mjs <main|rc3|rc5> <output-directory>')
  const series = JSON.parse(readFileSync(join(root, 'series.json'), 'utf8'))
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
  const entry = series.releases[release]
  if (entry === undefined) throw new Error(`unknown release ${JSON.stringify(release)}`)
  mkdirSync(output, { recursive: true })
  const patches = entry.patches.map((patch, position) => {
    const index = position + 1
    const total = entry.patches.length
    const name = patch.file.replace(/\.gz$/u, '')
    const compressed = readFileSync(join(root, patch.file))
    const raw = gunzipSync(compressed)
    const expected = manifest[name]
    const actual = { bytes: raw.length, sha256: sha256(raw) }
    if (expected === undefined || expected.bytes !== actual.bytes || expected.sha256 !== actual.sha256) {
      throw new Error(`manifest mismatch for ${name}`)
    }
    const level = CAPABILITY_LEVELS[index]
    if (level === undefined) throw new Error(`no upstream capability level assigned for patch ${index}; update CAPABILITY_LEVELS deliberately`)
    const outputName = basename(name)
    writeFileSync(join(output, outputName), renumber(raw, index, total))
    const subject = completeSubject(raw.toString())
    return { file: outputName, commit: patch.commit, capabilityLevel: level, subject }
  })
  const metadata = {
    schema: 'dsh.browser.upstream-patch-series/v1',
    release,
    baseCommit: entry.baseCommit,
    sourceCommit: entry.sourceCommit,
    baseTree: entry.baseTree,
    sourceTree: entry.sourceTree,
    proposal: 'dev-docs/protocol/upstream-sidebar-api-proposal.md',
    patches,
  }
  writeFileSync(join(output, 'upstream-series.json'), `${JSON.stringify(metadata, null, 2)}\n`)
  return metadata
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const metadata = prepareUpstreamSeries(process.argv[2], process.argv[3])
  console.log(`${metadata.release}: wrote ${metadata.patches.length} upstream patches covering ${[...new Set(metadata.patches.map(patch => patch.capabilityLevel))].join(', ')}`)
}
