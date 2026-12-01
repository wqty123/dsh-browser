import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function measureSpec(file, text) {
  const spec = JSON.parse(text)
  const targets = Array.isArray(spec.targets) ? spec.targets : []
  let edits = 0
  let anchorBytes = 0
  let replacementBytes = 0
  let netAddedBytes = 0
  for (const target of targets) {
    for (const edit of Array.isArray(target.edits) ? target.edits : []) {
      edits += 1
      const before = Buffer.byteLength(String(edit.before ?? ''))
      const after = Buffer.byteLength(String(edit.after ?? ''))
      anchorBytes += before
      replacementBytes += after
      netAddedBytes += Math.max(0, after - before)
    }
  }
  return { file, revision: spec.revision ?? null, targets: targets.length, edits, anchorBytes, replacementBytes, netAddedBytes }
}

export function measureSurface(root = new URL('../dsh-host-patch/', import.meta.url)) {
  const files = ['rc3.json', 'rc5.json', 'v023-alpha3.json', 'tauri.json']
  const specs = files.map(file => measureSpec(file, readFileSync(new URL(`./${file}`, root), 'utf8')))
  const totals = specs.reduce((total, spec) => ({
    targets: total.targets + spec.targets,
    edits: total.edits + spec.edits,
    anchorBytes: total.anchorBytes + spec.anchorBytes,
    replacementBytes: total.replacementBytes + spec.replacementBytes,
    netAddedBytes: total.netAddedBytes + spec.netAddedBytes,
  }), { targets: 0, edits: 0, anchorBytes: 0, replacementBytes: 0, netAddedBytes: 0 })
  return { schema: 1, specs, totals }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const report = measureSurface()
  for (const spec of report.specs) {
    console.log(`${spec.file}: targets=${spec.targets} edits=${spec.edits} anchors=${spec.anchorBytes} replacements=${spec.replacementBytes} net-added=${spec.netAddedBytes}`)
  }
  console.log(`total: targets=${report.totals.targets} edits=${report.totals.edits} anchors=${report.totals.anchorBytes} replacements=${report.totals.replacementBytes} net-added=${report.totals.netAddedBytes}`)
}
