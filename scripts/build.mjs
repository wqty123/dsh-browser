// Build entry: the host side compiles to `lib/` with tsc and type errors block the build, and the
// client half is written directly by `scripts/build-client.mjs` as `lib/client.js` in DSH 0.2.3
// envelope form (`window.__ModuleLoader__.load({ id, factory, meta })` + `meta().stylesheets`).
// Export finalization and shape guards run last.
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const cwd = process.cwd()

/**
 * Run one node command and print its output.
 * @param args - node arguments (the first is the script path).
 * @param allowFailure - whether a non-zero exit is acceptable.
 */
function runNode(args, allowFailure = false) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
  const code = result.status ?? 1
  if (code !== 0 && !allowFailure) {
    console.error(`[build] node ${args.join(' ')} failed with exit code ${code}`)
    process.exit(code)
  }
}

/**
 * Locate an executable script inside a package, walking toward the repository root for node_modules.
 * @param relative - path relative to node_modules.
 * @param packageName - package name used in errors.
 * @returns the absolute path.
 */
function entryOf(relative, packageName) {
  let dir = cwd
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(dir, 'node_modules', relative)
    if (existsSync(candidate)) return candidate
    const parent = join(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  console.error(`[build] cannot find the ${packageName} entry after walking up 6 levels: node_modules/${relative}`)
  process.exit(1)
}

// 1) Host side: tsc → lib/ (`rewriteRelativeImportExtensions` rewrites `./x.ts` as `./x.js`)
// TypeScript is incremental-by-addition only: it never removes output for a source that moved.
// Release packages include all of lib/, so every build starts from an empty artifact directory
// rather than shipping a superseded module beside its replacement.
rmSync(join(cwd, 'lib'), { recursive: true, force: true })
runNode([entryOf('typescript/bin/tsc', 'typescript'), '-p', 'tsconfig.build.json'])
runNode(['scripts/bundle-host.mjs'])

// 2) Client half: rolldown + lightningcss → lib/client.js (0.2.3 `{ id, factory, meta }` envelope)
runNode(['scripts/build-client.mjs'])

// 3) Remove legacy dist/client.* artifacts so stale output cannot remain in release packages
for (const file of [
  join(cwd, 'dist', 'client.cjs'),
  join(cwd, 'dist', 'client.mjs'),
  join(cwd, 'dist', 'client.mjs.map'),
]) {
  if (existsSync(file)) {
    rmSync(file, { force: true })
    console.log(`[build] removed legacy client artifact: ${file}`)
  }
}

// 4) Export finalization: restore the two export sets, dev→src and publish→lib
runNode(['scripts/fix-exports.mjs'])

// 5) Export guard: fail immediately when the shape or envelope is invalid
runNode(['scripts/verify-exports.mjs'])

console.log('[build] complete: lib/<host side> + lib/client.js<client half>')
