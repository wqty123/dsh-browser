import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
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
  }).finally(() => bundle.close())
  return output.flatMap(chunk => Object.keys(chunk.modules ?? {}))
}

/**
 * Write the licenses of the packages a bundle inlined beside it.
 * @param destination - bundle output file URL.
 * @param filename - license file name beside the bundle.
 * @param manifests - package.json paths to copy license text for.
 */
async function writeLicenseNotices(destination, filename, manifests) {
  const licenses = await Promise.all(manifests.map(async manifest =>
    JSON.parse(await readFile(manifest, 'utf8')).name + '\n\n' + await readFile(join(dirname(manifest), 'LICENSE'), 'utf8')))
  await writeFile(new URL(filename, destination), licenses.join('\n\n'))
}

export async function bundleHostCookies(destination = new URL('../lib/browser-electron/guest-cookie-jar.js', import.meta.url)) {
  const modules = await bundleHostModule(
    new URL('../src/browser-electron/guest-cookie-jar.ts', import.meta.url),
    destination,
    '/*! Includes tldts and tldts-core (MIT); see guest-cookie-jar.LICENSE.txt. */',
  )
  const tldts = require.resolve('tldts/package.json')
  const core = createRequire(tldts).resolve('tldts-core/package.json')
  await writeLicenseNotices(destination, 'guest-cookie-jar.LICENSE.txt', [tldts, core])
  return modules
}

export async function bundleHostUndici(destination = new URL('../lib/browser-electron/undici-runtime.js', import.meta.url)) {
  const modules = await bundleHostModule(
    new URL('../src/browser-electron/undici-runtime.ts', import.meta.url),
    destination,
    '/*! Includes undici (MIT); see undici-runtime.LICENSE.txt. */',
  )
  await writeLicenseNotices(destination, 'undici-runtime.LICENSE.txt', [require.resolve('undici/package.json')])
  return modules
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await bundleHostCookies()
  await bundleHostUndici()
}
