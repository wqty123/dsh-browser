// Export guard: at the end of the build, assert both export sets and the DSH 0.2.3 client artifact
// envelope so regressions such as dev pointing at bundled output or losing a style delivery channel do not recur.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8').replace(/^\uFEFF/, ''))
const problems = []

// An installed release package does not carry its own node_modules: host-side lib may bare-import only
// host peers (plus Electron itself). Every other runtime dependency must be inlined at build time like
// tldts/undici, or the unpacked tarball entry fails during import.
const root = fileURLToPath(new URL('..', import.meta.url))
const libRoot = join(root, 'lib')
const hostProvided = new Set([...Object.keys(manifest.peerDependencies ?? {}), 'electron'])

function javascriptFiles(directory) {
  if (!existsSync(directory)) return []
  const files = []
  for (const entry of readdirSync(directory)) {
    const file = join(directory, entry)
    if (statSync(file).isDirectory()) files.push(...javascriptFiles(file))
    else if (entry.endsWith('.js')) files.push(file)
  }
  return files
}

function packageRoot(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

function externalSpecifiers(code) {
  const specifiers = []
  const patterns = [
    /(?:^|[;\n])\s*(?:import\s+(?:[^'";]+\s+from\s+)?|export\s+[^'";]+\s+from\s+)['"]([^'"]+)['"]/gu,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
  ]
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      const specifier = match[1]
      // Interpolated specifiers are not static bare imports; PDF.js embeds one in its worker bootstrap source.
      if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('data:') || specifier.includes('${') || isBuiltin(specifier)) continue
      specifiers.push(specifier)
    }
  }
  return [...new Set(specifiers)]
}

for (const file of javascriptFiles(libRoot)) {
  const local = relative(libRoot, file).split('\\').join('/')
  if (local === 'client.js') continue
  for (const specifier of externalSpecifiers(readFileSync(file, 'utf8'))) {
    if (!hostProvided.has(packageRoot(specifier))) {
      problems.push(`${local}: bare import ${specifier} fails in a release package without node_modules; inline this runtime dependency`)
    }
  }
}

if (manifest.exports?.['./host-main'] !== undefined || manifest.publishConfig?.exports?.['./host-main'] !== undefined) {
  problems.push('standalone host-main must not be exported by the sidebar-only package')
}

const devClient = manifest.exports?.['./client']
const publishClient = manifest.publishConfig?.exports?.['./client']

if (typeof devClient !== 'string' || !devClient.endsWith('src/client/index.ts')) {
  problems.push(`exports['./client'] must point to source (currently ${JSON.stringify(devClient)}): dev lets the host build chain process the client half,`
    + 'while pointing at bundled output makes the browser load the CJS factory before `window.__ModuleLoader__` is ready and throw `Cannot read properties of undefined (reading \'load\')`')
}
if (publishClient !== './lib/client.js') {
  problems.push(`publishConfig.exports['./client'] must be ./lib/client.js (currently ${JSON.stringify(publishClient)})`)
}
if (typeof manifest.exports?.['.'] !== 'string' || !manifest.exports['.'].endsWith('src/index.ts')) {
  problems.push('exports[\'.\'] must point to source src/index.ts (dev form)')
}
if (manifest.publishConfig?.exports?.['.'] !== './lib/index.js') {
  problems.push("publishConfig.exports['.'] must be ./lib/index.js (tsc output; bundled output retains .ts specifiers)")
}

const clientBundleUrl = new URL('../lib/client.js', import.meta.url)
if (!existsSync(clientBundleUrl)) {
  problems.push('lib/client.js is missing: the build did not produce the DSH 0.2.3 client factory')
} else {
  const clientCode = readFileSync(clientBundleUrl, 'utf8')
  const expectedBanner = `window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => {`
  const preamble = `var __dshMetaConsumed = false;\nvar __dshStyleTags = [];\n`
  if (!clientCode.startsWith(preamble + expectedBanner)) {
    problems.push(`lib/client.js must start with the shared latch variables + ${expectedBanner}`)
  }
  if (!clientCode.includes('meta: () => { __dshMetaConsumed = true;')) {
    problems.push('lib/client.js meta() must flip the consumption latch when the host calls it and hand stylesheets to the host')
  }
  if (!clientCode.includes('return { stylesheets:')) {
    problems.push('lib/client.js must hand stylesheets to the host through meta().stylesheets')
  }
  if (!clientCode.includes('data-plugin-css')) {
    problems.push('lib/client.js must also carry the <style data-plugin-css> self-injection fallback: 0.2.2-rc.5 hosts do not consume meta().stylesheets,'
      + 'and without it the whole plugin style tree is lost and native views collapse into a 575×0 blank page')
  }
}

const distDir = new URL('../dist/', import.meta.url)
for (const forbidden of ['client.cjs', 'client.mjs', 'client.mjs.map']) {
  if (existsSync(new URL(forbidden, distDir))) {
    problems.push(`dist/${forbidden} must not exist: client artifacts have been consolidated into lib/client.js`)
  }
}

if (problems.length > 0) {
  console.error('[exports-guard] invalid export or client artifact shape:')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
console.log('[exports-guard] passed: dev→src / publish→lib + lib/client.js (0.2.3 envelope meta().stylesheets + rc.5 self-injection fallback)')
