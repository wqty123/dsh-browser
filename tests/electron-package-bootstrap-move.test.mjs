import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import {
  createWindowsDirectoryJunction,
  dependencyClosureComplete,
  moveStagedModules,
} from '../scripts/electron-package-bootstrap.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh electron move '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/** Create the absolute directory junction a pnpm virtual store uses on Windows. */
function junction(target, link) {
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : undefined)
}

function writeManifest(directory, manifest) {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest))
}

/**
 * The pnpm virtual-store layout from the issue: the top-level electron entry and its dependency
 * link are absolute junctions into .pnpm. Nothing exists under the destination runtime yet.
 */
function pnpmStaging(root, options = {}) {
  const runtime = join(root, 'runtime')
  const staging = join(root, '.staging-1-regression')
  const modules = join(staging, 'node_modules')
  const store = join(modules, '.pnpm')
  const electron = join(store, 'electron@44.10.0', 'node_modules', 'electron')
  writeManifest(electron, {
    name: 'electron',
    version: '44.10.0',
    dependencies: options.dependencies ?? { '@electron/get': '1.0.0' },
  })
  writeFileSync(join(electron, 'install.js'),
    "require('node:fs').writeFileSync(process.env.DSH_MOVE_TEST_MARKER, 'installer reached')\n")
  const links = []
  if (options.missingDependency !== true) {
    const dependency = join(store, '@electron+get@1.0.0', 'node_modules', '@electron', 'get')
    writeManifest(dependency, { name: '@electron/get', version: '1.0.0' })
    links.push([join(store, 'electron@44.10.0', 'node_modules', '@electron', 'get'), dependency])
  }
  links.push([join(modules, 'electron'), electron])
  if (options.globalJunctions === true) {
    for (const [link] of links) mkdirSync(dirname(link), { recursive: true })
    createGlobalJunctions(links)
  } else {
    for (const [link, target] of links) junction(target, link)
  }
  mkdirSync(runtime, { recursive: true })
  return { runtime, staging, modules, store, electron }
}

/**
 * Build the exact reparse point the issue reports: a junction whose substitute name is
 * \\??\\Global\\C:\\... instead of \\??\\C:\\... . Node 24.22.3 then reports lstat().isSymbolicLink()
 * false, readlinkSync() EINVAL and a non-resolving JavaScript realpathSync() for it. The only
 * portable way to write that substitute name is FSCTL_SET_REPARSE_POINT from PowerShell/C#.
 */
function createGlobalJunctions(pairs) {
  const toolRoot = mkdtempSync(join(tmpdir(), 'dsh global junction tool '))
  try {
    const script = join(toolRoot, 'global-junction.ps1')
    writeFileSync(script, [
      '$ErrorActionPreference = "Stop"',
      "Add-Type -TypeDefinition @'",
      'using System;',
      'using System.Runtime.InteropServices;',
      'using System.Text;',
      'public static class GlobalJunction {',
      '  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
      '  static extern bool CreateDirectoryW(string lpPathName, IntPtr lpSecurityAttributes);',
      '  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
      '  static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);',
      '  [DllImport("kernel32.dll", SetLastError = true)]',
      '  static extern bool DeviceIoControl(IntPtr hDevice, uint dwIoControlCode, byte[] lpInBuffer, int nInBufferSize, IntPtr lpOutBuffer, int nOutBufferSize, out int lpBytesReturned, IntPtr lpOverlapped);',
      '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr hObject);',
      '  public static void Create(string link, string target) {',
      '    if (!CreateDirectoryW(link, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());',
      '    IntPtr h = CreateFileW(link, 0x40000000, 0, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero);',
      '    if (h == new IntPtr(-1)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());',
      '    try {',
      '      byte[] subBytes = Encoding.Unicode.GetBytes("\\\\??\\\\Global\\\\" + target);',
      '      byte[] printBytes = Encoding.Unicode.GetBytes(target);',
      '      int pathLength = subBytes.Length + 2 + printBytes.Length + 2;',
      '      byte[] data = new byte[16 + pathLength];',
      '      Array.Copy(BitConverter.GetBytes((uint)0xA0000003), 0, data, 0, 4);',
      '      Array.Copy(BitConverter.GetBytes((ushort)(8 + pathLength)), 0, data, 4, 2);',
      '      Array.Copy(BitConverter.GetBytes((ushort)0), 0, data, 8, 2);',
      '      Array.Copy(BitConverter.GetBytes((ushort)subBytes.Length), 0, data, 10, 2);',
      '      Array.Copy(BitConverter.GetBytes((ushort)(subBytes.Length + 2)), 0, data, 12, 2);',
      '      Array.Copy(BitConverter.GetBytes((ushort)printBytes.Length), 0, data, 14, 2);',
      '      Array.Copy(subBytes, 0, data, 16, subBytes.Length);',
      '      Array.Copy(printBytes, 0, data, 16 + subBytes.Length + 2, printBytes.Length);',
      '      int returned;',
      '      if (!DeviceIoControl(h, 0x000900A4, data, data.Length, IntPtr.Zero, 0, out returned, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());',
      '    } finally { CloseHandle(h); }',
      '  }',
      '}',
      "'@",
      '$items = $env:DSH_GLOBAL_JUNCTION_LIST | ConvertFrom-Json',
      'foreach ($item in $items) { [GlobalJunction]::Create($item.link, $item.target) }',
    ].join('\n') + '\n')
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      env: { ...process.env, DSH_GLOBAL_JUNCTION_LIST: JSON.stringify(pairs.map(([link, target]) => ({ link, target }))) },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
    })
    if (result.status !== 0) throw new Error(`could not create the Global-namespaced junction: ${result.stderr ?? result.stdout}`)
  } finally {
    rmSync(toolRoot, { recursive: true, force: true })
  }
}


test('Global-namespaced junctions from Node 24.22.3 are detected, moved and rewritten', { skip: process.platform !== 'win32' }, t => {
  const root = fixture(t)
  const { runtime, staging, store, electron } = pnpmStaging(root, { globalJunctions: true })
  const top = join(staging, 'node_modules', 'electron')
  assert.equal(lstatSync(top).isSymbolicLink(), false, 'the crafted junction must reproduce the Node 24.22.3 report')
  assert.throws(() => readlinkSync(top), /EINVAL/)
  assert.equal(realpathSync.native(top).toLowerCase(), electron.toLowerCase())

  moveStagedModules(staging, runtime)
  const moved = join(runtime, 'node_modules', 'electron')
  assert.equal(existsSync(join(moved, 'install.js')), true)
  assert.equal(dependencyClosureComplete(moved, runtime), true)
  assert.equal(lstatSync(moved).isSymbolicLink(), true)
  assert.equal(resolve(readlinkSync(moved)).toLowerCase().includes('.staging-'), false)
  const nested = join(runtime, 'node_modules', '.pnpm', 'electron@44.10.0', 'node_modules', '@electron', 'get')
  assert.equal(resolve(readlinkSync(nested)).toLowerCase().includes('.staging-'), false)
  for (const link of collectLinks(join(runtime, 'node_modules'))) {
    assert.equal(lstatSync(link).isSymbolicLink(), true, link)
    assert.equal(existsSync(link), true, link)
  }
})
function collectLinks(directory, links = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isSymbolicLink()) links.push(path)
    else if (entry.isDirectory()) collectLinks(path, links)
  }
  return links
}

test('a first install with no old runtime moves first, rewrites pnpm junctions, and reaches install.js', t => {
  const root = fixture(t)
  const { runtime, staging } = pnpmStaging(root)
  assert.equal(existsSync(join(runtime, 'node_modules')), false, 'the old runtime must not be required')
  moveStagedModules(staging, runtime)
  const moved = join(runtime, 'node_modules', 'electron')
  const realElectron = join(runtime, 'node_modules', '.pnpm', 'electron@44.10.0', 'node_modules', 'electron')
  assert.equal(existsSync(join(moved, 'install.js')), true)
  assert.equal(dependencyClosureComplete(moved, runtime), true)
  assert.equal(dependencyClosureComplete(realElectron, runtime), true)
  assert.equal(lstatSync(moved).isSymbolicLink(), true)
  assert.equal(resolve(readlinkSync(moved)).toLowerCase().includes('.staging-'), false)
  assert.equal(realpathSync(moved).toLowerCase(), realpathSync(realElectron).toLowerCase())

  const links = collectLinks(join(runtime, 'node_modules'))
  assert.ok(links.length >= 2, 'top-level and nested pnpm links remain links')
  for (const link of links) {
    assert.equal(lstatSync(link).isSymbolicLink(), true, link)
    assert.equal(existsSync(link), true, link)
    assert.equal(resolve(readlinkSync(link)).toLowerCase().includes('.staging-'), false, link)
  }
  assert.equal(existsSync(join(staging, 'node_modules')), false)

  const marker = join(root, 'installer marker.txt')
  const run = spawnSync(process.execPath, [join(moved, 'install.js')], {
    cwd: root,
    env: { ...process.env, DSH_MOVE_TEST_MARKER: marker },
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(readFileSync(marker, 'utf8'), 'installer reached')
})

test('an incomplete dependency closure after the move rolls back to the previous runtime', t => {
  const root = fixture(t)
  const { runtime, staging } = pnpmStaging(root, { missingDependency: true })
  const old = join(runtime, 'node_modules', 'electron')
  mkdirSync(old, { recursive: true })
  writeFileSync(join(old, 'package.json'), JSON.stringify({ name: 'electron', version: '1.0.0' }))
  writeFileSync(join(old, 'install.js'), 'old installer content')
  writeFileSync(join(old, 'sentinel.txt'), 'keep me')

  assert.throws(() => moveStagedModules(staging, runtime), /incomplete dependency closure/)
  assert.equal(readFileSync(join(old, 'sentinel.txt'), 'utf8'), 'keep me')
  assert.equal(JSON.parse(readFileSync(join(old, 'package.json'), 'utf8')).version, '1.0.0')
  assert.deepEqual(readdirSync(runtime), ['node_modules'])
  assert.deepEqual(readdirSync(join(runtime, 'node_modules')), ['electron'])
})

test('an incomplete dependency closure after a first move leaves no partial runtime or backup', t => {
  const root = fixture(t)
  const { runtime, staging } = pnpmStaging(root, { missingDependency: true })
  assert.throws(() => moveStagedModules(staging, runtime), /incomplete dependency closure/)
  assert.equal(existsSync(join(runtime, 'node_modules')), false)
  assert.deepEqual(readdirSync(runtime).filter(name => name.startsWith('.node_modules-previous-')), [])
  assert.equal(existsSync(join(staging, 'node_modules')), false)
})

test('a link rewrite failure restores the previous runtime instead of leaving staged links behind', t => {
  const root = fixture(t)
  const layout = pnpmStaging(root)
  const old = join(layout.runtime, 'node_modules', 'electron')
  mkdirSync(old, { recursive: true })
  writeFileSync(join(old, 'package.json'), JSON.stringify({ name: 'electron', version: '1.0.0' }))
  writeFileSync(join(old, 'sentinel.txt'), 'old runtime survives')
  // Make one staged junction dangle so rewriting its moved target cannot stat the directory.
  rmSync(join(layout.store, '@electron+get@1.0.0'), { recursive: true, force: true })

  assert.throws(() => moveStagedModules(layout.staging, layout.runtime))
  assert.equal(readFileSync(join(old, 'sentinel.txt'), 'utf8'), 'old runtime survives')
  assert.deepEqual(readdirSync(layout.runtime), ['node_modules'])
  assert.deepEqual(readdirSync(join(layout.runtime, 'node_modules')), ['electron'])
})

test('Windows junctions created by the helper are readable links, including the mklink fallback', { skip: process.platform !== 'win32' }, t => {
  const root = fixture(t)
  const target = join(root, 'real target & (x)')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'file.txt'), 'x')
  for (const [label, useSystemCommand] of [['auto', false], ['mklink', true]]) {
    const link = join(root, `link ${label}`)
    createWindowsDirectoryJunction(target, link, useSystemCommand)
    assert.equal(lstatSync(link).isSymbolicLink(), true, label)
    assert.equal(resolve(readlinkSync(link)).toLowerCase(), target.toLowerCase(), label)
    assert.equal(realpathSync(link).toLowerCase(), target.toLowerCase(), label)
    assert.equal(existsSync(join(link, 'file.txt')), true, label)
  }
})
