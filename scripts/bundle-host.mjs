import { createRequire } from 'node:module'
import { minify } from 'terser'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)

/**
 * Bundle one host-side module with its non-host runtime dependencies.
 * @param input - source entry URL.
 * @param destination - output file URL.
 * @param banner - license banner for the bundle.
 * @returns the module paths rolldown included.
 */
async function bundleHostModule(input, destination, banner) {
  const { rolldown } = await import(pathToFileURL(createRequire(require.resolve('tsdown')).resolve('rolldown')).href)
  const bundle = await rolldown({
    input: fileURLToPath(input),
    platform: 'node',
    resolve: { mainFields: ['module', 'main'] },
  })
  const { output } = await bundle.write({
    file: fileURLToPath(destination),
    format: 'esm',
    banner,
    codeSplitting: false,
  }).finally(() => bundle.close())
  return output.flatMap(chunk => Object.keys(chunk.modules ?? {}))
}

async function licenseFiles(directory) {
  const files = []
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name === 'node_modules') continue
    const file = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...await licenseFiles(file))
    else if (entry.isFile() && entry.name.toLowerCase().startsWith('license')) files.push(file)
  }
  return files
}

/**
 * Write the licenses of the packages a bundle inlined beside it.
 * @param destination - bundle output file URL.
 * @param filename - license file name beside the bundle.
 * @param manifests - package.json paths to copy license text for.
 */
async function writeLicenseNotices(destination, filename, manifests) {
  const licenses = []
  for (const manifest of manifests) {
    const directory = dirname(manifest)
    const name = JSON.parse(await readFile(manifest, 'utf8')).name
    for (const license of await licenseFiles(directory)) {
      const local = relative(directory, license).split('\\').join('/')
      licenses.push((local === 'LICENSE' ? name : `${name}: ${local}`) + '\n\n' + await readFile(license, 'utf8'))
    }
  }
  await writeFile(new URL(filename, destination), licenses.join('\n\n'))
}

export async function bundleHostCookies(destination = new URL('../lib/host/guest-cookie-jar.js', import.meta.url)) {
  const modules = await bundleHostModule(
    new URL('../src/host/guest-cookie-jar.ts', import.meta.url),
    destination,
    '/*! Includes tldts and tldts-core (MIT); see guest-cookie-jar.LICENSE.txt. */',
  )
  const tldts = require.resolve('tldts/package.json')
  const core = createRequire(tldts).resolve('tldts-core/package.json')
  await writeLicenseNotices(destination, 'guest-cookie-jar.LICENSE.txt', [tldts, core])
  return modules
}

export async function bundleHostPdfExtraction(destination = new URL('../lib/tool-browser/pdf-extract.js', import.meta.url)) {
  const banner = '/*! Includes unpdf and PDF.js (MIT/Apache-2.0); see pdf-extract.LICENSE.txt. */'
  const modules = await bundleHostModule(
    new URL('../src/tool-browser/pdf-extract.ts', import.meta.url),
    destination,
    banner,
  )
  const unpdfEntry = require.resolve('unpdf')
  const bundled = await readFile(destination, 'utf8')
  const minified = await minify(bundled, { module: true, compress: true, mangle: true })
  if (minified.code === undefined) throw new Error('terser produced no output for the PDF extraction bundle')
  await writeFile(destination, `${banner}\n${minified.code}\n`)
  await writeLicenseNotices(destination, 'pdf-extract.LICENSE.txt', [join(dirname(unpdfEntry), '..', 'package.json')])
  return modules
}

export async function bundleHostUndici(destination = new URL('../lib/host/undici-runtime.js', import.meta.url)) {
  const modules = await bundleHostModule(
    new URL('../src/host/undici-runtime.ts', import.meta.url),
    destination,
    '/*! Includes undici (MIT); see undici-runtime.LICENSE.txt. */',
  )
  await writeLicenseNotices(destination, 'undici-runtime.LICENSE.txt', [require.resolve('undici/package.json')])
  return modules
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await bundleHostCookies()
  await bundleHostPdfExtraction()
  await bundleHostUndici()
}
