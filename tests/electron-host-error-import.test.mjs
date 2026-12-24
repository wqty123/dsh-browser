// Regression for issue #524: the standalone Electron entry must load with plain Node ESM
// resolution, where the DSH host loader has not made @deepseek-ai/dsh-error available.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('standalone Electron host entry loads without @deepseek-ai/dsh-error', t => {
  const repo = fileURLToPath(new URL('..', import.meta.url))
  const temp = mkdtempSync(join(tmpdir(), 'dsh-host-closure-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  cpSync(join(repo, 'lib'), join(temp, 'lib'), { recursive: true })
  cpSync(join(repo, 'assets'), join(temp, 'assets'), { recursive: true })
  cpSync(join(repo, 'desktop-bridge'), join(temp, 'desktop-bridge'), { recursive: true })
  writeFileSync(join(temp, 'package.json'), JSON.stringify({ type: 'module' }))
  const electronDir = join(temp, 'node_modules', 'electron')
  mkdirSync(electronDir, { recursive: true })
  writeFileSync(join(electronDir, 'package.json'), JSON.stringify({ name: 'electron', version: '0.0.0-test', type: 'module', main: 'index.js' }))
  writeFileSync(join(electronDir, 'index.js'), [
    "const noop = () => {}",
    "const never = () => new Promise(() => {})",
    "export const app = { commandLine: { getSwitchValue: () => '', appendSwitch: noop }, whenReady: never, on: noop, once: noop, setPath: noop, quit: noop, exit: noop }",
    "export const session = { defaultSession: { setPermissionCheckHandler: noop, setPermissionRequestHandler: noop, getPreloads: () => [], setPreloads: noop, getUserAgent: () => '', setUserAgent: noop } }",
    "export const BrowserWindow = class {}",
    "export const WebContentsView = class {}",
    "export const dialog = { showMessageBox: async () => ({ response: 0 }) }",
    "export const Menu = { setApplicationMenu: noop }",
    "export const shell = { openExternal: async () => {} }",
    "export const screen = { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 }, bounds: { x: 0, y: 0, width: 1280, height: 800 } }) }",
    "export const clipboard = { writeText: noop, readText: () => '' }",
    "export const ClipboardItem = class {}",
  ].join('\n'))
  assert.doesNotMatch(readFileSync(join(temp, 'lib', 'browser', 'types.js'), 'utf8'), /^\s*import\b[^;]*@deepseek-ai\//mu)
  const script = [
    "const mod = await import('./lib/browser-electron/host-main.js')",
    "const { BrowserError } = await import('./lib/browser/types.js')",
    "if (typeof mod.disposeReferenceEntries !== 'function') throw new Error('host entry did not export its API')",
    "const cause = new Error('root')",
    "const error = new BrowserError('boom', 'BROWSER_TEST_CODE', { cause })",
    "if (!(error instanceof Error) || error.name !== 'BrowserError' || error.code !== 'BROWSER_TEST_CODE' || error.message !== 'boom' || error.cause !== cause) throw new Error('BrowserError compatibility fields changed')",
    "console.log('HOST_LOAD_OK')",
    "process.exit(0)",
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: temp,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
    env: { ...process.env, DSH_HOME: join(temp, 'dsh-home') },
  })
  assert.equal(result.status, 0, `host entry failed to load:\n${result.stderr ?? ''}\n${result.stdout ?? ''}`)
  assert.match(result.stdout, /HOST_LOAD_OK/)
})
