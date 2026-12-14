/**
 * Pack this plugin for consumers: build, stage the publish-form manifest, verify the runtime shape,
 * then `npm pack`.
 *
 * WHY THIS EXISTS
 * A hand-picked staging directory is how the 1.0.3 publish shipped WITHOUT `browser-extension/`:
 * `native-host/install.mjs` imports `../browser-extension/constants.mjs`, so every native-host
 * registration failed with ERR_MODULE_NOT_FOUND on a real desktop install. The `files` field in
 * package.json already lists everything a consumer needs; this script copies the checkout, lets
 * `files` govern the tarball, and refuses to pack when a consumer-critical path is missing.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stagePublishManifest } from './publish-manifest.mjs'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

/** Paths a consumer install must contain, relative to the package root. */
export const CONSUMER_PATHS = [
  'lib/index.js',
  'lib/client.js',
  'lib/browser/runtime.js',
  'lib/browser-electron/entry.js',
  'lib/tool-browser/index.js',
  'lib/startpage.js',
  'cordis.patch.yml',
  // native-host/install.mjs imports this; a tarball without it cannot register the extension.
  'browser-extension/constants.mjs',
  'native-host/install.mjs',
  'desktop-bridge/install.mjs',
  'desktop-bridge/webview-autofill.mjs',
  'desktop-bridge/autofill-inpage-source.mjs',
  'desktop-bridge/request-tauri-quit.ps1',
]

/** Directories never copied into a staged package. */
const EXCLUDED = new Set(['node_modules', '.git', '.dsh-sdk-types', 'dist'])

/**
 * Copy the checkout into a staging directory.
 * @param root - the checkout.
 * @param target - the staging directory.
 */
export function copyCheckout(root, target) {
  cpSync(root, target, {
    recursive: true,
    force: true,
    filter: source => {
      const relative = source.slice(root.length).replace(/^[\\/]/u, '')
      const head = relative.split(/[\\/]/u)[0]
      return head === '' || !EXCLUDED.has(head)
    },
  })
  rmSync(join(target, 'lib', '__tests__'), { recursive: true, force: true })
}

/**
 * Fail when the staged tree is missing something a consumer runtime needs.
 * @param target - the staging directory.
 * @returns the missing paths.
 */
export function missingConsumerPaths(target) {
  return CONSUMER_PATHS.filter(path => !existsSync(join(target, path)))
}

/**
 * List files that exist but carry no bytes — a tarball that ships one of these is broken in a way
 * the file list cannot show. The published 1.2.0 carried five 0-byte `v023-alpha3-revision*.json.gz`
 * files, which made `apply.mjs` throw while `browser-electron` was imported, so no browser provider
 * was ever registered (issue #188).
 * @param target - the staging directory.
 * @param options - `include` to limit the scan to matching extensions.
 * @returns the empty paths, relative to `target`.
 */
export function zeroByteFiles(target, options = {}) {
  const found = []
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (!entry.isFile()) continue
      if (options.include !== undefined && !options.include.some(extension => entry.name.endsWith(extension))) continue
      if (statSync(full).size === 0) found.push(relative(target, full).split('\\').join('/'))
    }
  }
  walk(target)
  return found.sort()
}

/**
 * Non-secret release evidence for one tarball. The dependency sections are the exact manifest
 * ranges consumers will resolve; the digest is over the bytes copied to the release destination.
 * @param tarball - tarball path.
 * @param manifest - publish-form package manifest.
 * @param packReport - npm pack JSON entry.
 * @returns the evidence document.
 */
export function releaseEvidence(tarball, manifest, packReport = {}) {
  const bytes = readFileSync(tarball)
  return {
    schema: 'dsh.browser.release-evidence/v1',
    generatedAt: new Date().toISOString(),
    package: { name: manifest.name, version: manifest.version },
    tarball: {
      path: tarball,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      npmIntegrity: packReport.integrity,
      npmShasum: packReport.shasum,
      fileCount: Array.isArray(packReport.files) ? packReport.files.length : undefined,
    },
    toolchain: { node: process.version, platform: process.platform, arch: process.arch },
    dependencies: {
      dependencies: manifest.dependencies ?? {},
      peerDependencies: manifest.peerDependencies ?? {},
      optionalDependencies: manifest.optionalDependencies ?? {},
    },
  }
}

/**
 * Build and pack.
 * @param options - build first (default true) and where to put the tarball.
 * @returns the tarball path.
 */
export function pack(options = {}) {
  if (options.build !== false) {
    const build = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: ROOT, stdio: 'inherit' })
    if ((build.status ?? 1) !== 0) throw new Error('build failed; nothing was packed')
  }
  const staging = mkdtempSync(join(tmpdir(), 'dsh-browser-pack-'))
  try {
    copyCheckout(ROOT, staging)
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    const { manifest: staged } = stagePublishManifest(manifest)
    writeFileSync(join(staging, 'package.json'), `${JSON.stringify(staged, null, 2)}\n`, 'utf8')
    const missing = missingConsumerPaths(staging)
    if (missing.length > 0) throw new Error(`staged package is missing ${missing.join(', ')}`)
    const empty = zeroByteFiles(staging)
    if (empty.length > 0) throw new Error(`staged package contains empty files: ${empty.join(', ')}`)
    const packed = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--json'], { cwd: staging, encoding: 'utf8', shell: process.platform === 'win32' })
    if ((packed.status ?? 1) !== 0) throw new Error(`npm pack failed: ${packed.stderr ?? packed.stdout ?? ''}`)
    const report = JSON.parse(packed.stdout)
    const filename = report[0]?.filename
    if (filename === undefined) throw new Error('npm pack reported no filename')
    const destination = resolve(options.outDir ?? ROOT, filename)
    cpSync(join(staging, filename), destination)
    const evidence = releaseEvidence(destination, staged, report[0] ?? {})
    writeFileSync(`${destination}.evidence.json`, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
    return destination
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const tarball = pack({ build: !process.argv.includes('--no-build') })
  console.log(`[pack] ${tarball}`)
}
