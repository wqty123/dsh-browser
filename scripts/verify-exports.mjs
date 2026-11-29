// 出口守卫：在构建结束时断言两套出口与 DSH 0.2.3 客户端产物信封形态，避免「dev 指向打包产物」
// 或样式投递通道丢失等问题再次复发。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8').replace(/^\uFEFF/, ''))
const problems = []

// 发布包安装后不携带自己的 node_modules：宿主侧 lib 只能裸导入宿主 peer（以及 Electron 宿主自身）。
// 其他运行期依赖必须像 tldts/undici 一样在构建时内联，否则 tarball 解包后入口会在 import 阶段失败。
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
      if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('data:') || isBuiltin(specifier)) continue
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
      problems.push(`${local}: 裸导入 ${specifier} 会在无 node_modules 的发布包里失败；请内联该运行期依赖`)
    }
  }
}

if (manifest.exports?.['./host-main'] !== undefined || manifest.publishConfig?.exports?.['./host-main'] !== undefined) {
  problems.push('standalone host-main must not be exported by the sidebar-only package')
}

const devClient = manifest.exports?.['./client']
const publishClient = manifest.publishConfig?.exports?.['./client']

if (typeof devClient !== 'string' || !devClient.endsWith('src/client/index.ts')) {
  problems.push(`exports['./client'] 必须指向源码（当前 ${JSON.stringify(devClient)}）：dev 由宿主打包链处理客户端半，`
    + '指向打包产物会让浏览器在 `window.__ModuleLoader__` 就绪前加载 CJS 工厂并抛 `Cannot read properties of undefined (reading \'load\')`')
}
if (publishClient !== './lib/client.js') {
  problems.push(`publishConfig.exports['./client'] 必须是 ./lib/client.js（当前 ${JSON.stringify(publishClient)}）`)
}
if (typeof manifest.exports?.['.'] !== 'string' || !manifest.exports['.'].endsWith('src/index.ts')) {
  problems.push('exports[\'.\'] 必须指向源码 src/index.ts（dev 形态）')
}
if (manifest.publishConfig?.exports?.['.'] !== './lib/index.js') {
  problems.push("publishConfig.exports['.'] 必须是 ./lib/index.js（tsc 产物；打包产物会残留 .ts 说明符）")
}

const clientBundleUrl = new URL('../lib/client.js', import.meta.url)
if (!existsSync(clientBundleUrl)) {
  problems.push('lib/client.js 缺失：构建未产出 DSH 0.2.3 客户端工厂')
} else {
  const clientCode = readFileSync(clientBundleUrl, 'utf8')
  const expectedBanner = `window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => {`
  const preamble = `var __dshMetaConsumed = false;\nvar __dshStyleTags = [];\n`
  if (!clientCode.startsWith(preamble + expectedBanner)) {
    problems.push(`lib/client.js 必须以共享门闩变量 + ${expectedBanner} 开头`)
  }
  if (!clientCode.includes('meta: () => { __dshMetaConsumed = true;')) {
    problems.push('lib/client.js 的 meta() 必须在宿主调用时翻转折消费标志，并向宿主移交 stylesheets')
  }
  if (!clientCode.includes('return { stylesheets:')) {
    problems.push('lib/client.js 必须通过 meta().stylesheets 向宿主移交样式表')
  }
  if (!clientCode.includes('data-plugin-css')) {
    problems.push('lib/client.js 必须同时携带 <style data-plugin-css> 自注入回退：0.2.2-rc.5 宿主不消费 meta().stylesheets，'
      + '缺失时插件整棵样式树失效、原生视口塌成 575×0 空白页')
  }
}

const distDir = new URL('../dist/', import.meta.url)
for (const forbidden of ['client.cjs', 'client.mjs', 'client.mjs.map']) {
  if (existsSync(new URL(forbidden, distDir))) {
    problems.push(`dist/${forbidden} 必须不存在：客户端产物已统一切至 lib/client.js`)
  }
}

if (problems.length > 0) {
  console.error('[exports-guard] 出口或客户端产物形态不合格：')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
console.log('[exports-guard] 通过：dev→src / publish→lib + lib/client.js（0.2.3 信封 meta().stylesheets + rc.5 自注入回退）')
