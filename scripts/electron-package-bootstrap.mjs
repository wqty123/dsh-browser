/**
 * Shared bootstrap for the standalone Electron runtime.
 *
 * The runtime consumer only cares about one fact: `<runtime>/node_modules/electron/install.js`
 * exists with the dependencies Node will resolve when that script runs. npm is one way to create
 * that layout, not part of the contract. DSH Desktop installations commonly ship Node and pnpm but
 * no npm/npx, so this module treats the package manager as a replaceable transport.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

function pathValue(env) {
  return env.PATH ?? env.Path ?? env.path ?? ''
}

/** Whether an executable name can be found on PATH without launching it. */
export function commandExists(command, env = process.env, platform = process.platform) {
  if (command.includes('/') || command.includes('\\')) return existsSync(command)
  const extensions = platform === 'win32'
    ? String(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  for (const directory of pathValue(env).split(delimiter)) {
    if (directory === '') continue
    if (existsSync(join(directory, command))) return true
    for (const extension of extensions) {
      if (extension === '' || command.toLowerCase().endsWith(extension.toLowerCase())) continue
      if (existsSync(join(directory, command + extension))) return true
    }
  }
  return false
}

function readableFile(path) {
  try { return existsSync(path) ? path : undefined } catch { return undefined }
}

/**
 * Locate the pnpm bundled with a DSH runtime when this process is that runtime's Node binary or
 * the Desktop executable. The override exists for tests and for hosts whose layout is not known here.
 */
export function bundledPnpmScript(env = process.env, execPath = process.execPath) {
  const override = env.DSH_BROWSER_PNPM
  if (override !== undefined && override !== '' && isAbsolute(override) && readableFile(override)) return override
  const executableDirectory = dirname(execPath)
  const runtimePnpm = join('runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
  const candidates = [
    // Node runtime: <dependencies>/node/bin/node or <dependencies>/node/node.exe.
    join(executableDirectory, '..', '..', 'pnpm', 'bin', 'pnpm.mjs'),
    join(executableDirectory, '..', 'pnpm', 'bin', 'pnpm.mjs'),
    // Desktop executable layouts: <root>/DeepSeek Harness.exe or <root>/Contents/MacOS/<app>.
    join(executableDirectory, 'resources', runtimePnpm),
    join(executableDirectory, '..', 'Resources', runtimePnpm),
    join(executableDirectory, '..', 'resources', runtimePnpm),
  ]
  return candidates.find(path => readableFile(path))
}

/**
 * Choose the transport that can create the wrapper layout. npm remains first because it is the
 * historically verified path; bundled pnpm is the important fallback because it is part of the DSH
 * runtime whose absence of npm caused the original failure.
 */
export function resolvePackageManager(env = process.env, execPath = process.execPath, platform = process.platform) {
  const npm = platform === 'win32' ? 'npm.cmd' : 'npm'
  if (commandExists(npm, env, platform)) return { label: 'npm', command: npm, args: [], shell: platform === 'win32' }
  const bundled = bundledPnpmScript(env, execPath)
  if (bundled !== undefined) return { label: 'DSH bundled pnpm', command: execPath, args: [bundled], shell: false, pnpm: true }
  const pnpm = platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  if (commandExists(pnpm, env, platform)) return { label: 'pnpm', command: pnpm, args: [], shell: platform === 'win32', pnpm: true }
  return undefined
}

function windowsQuote(value) {
  return `"${String(value).replaceAll('"', '\\"')}"`
}

function installArguments(manager, stagingDir, spec, platform) {
  if (manager.pnpm === true) {
    const directory = platform === 'win32' && manager.shell === true ? windowsQuote(stagingDir) : stagingDir
    return [...manager.args, 'add', spec, '--ignore-scripts', '--dir', directory, '--no-lockfile']
  }
  const prefix = platform === 'win32' ? windowsQuote(stagingDir) : stagingDir
  return [...manager.args, 'install', '--no-save', '--no-package-lock', '--ignore-scripts', '--prefix', prefix, spec]
}

function spawnPackageManager(manager, argv, options) {
  return new Promise(resolve => {
    const child = spawn(manager.command, argv, {
      env: { ...(options.env ?? process.env), ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
      stdio: options.stdio ?? ['ignore', 'ignore', 'pipe'],
      shell: manager.shell === true,
      windowsHide: true,
    })
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2048) })
    let failure
    const abort = () => { try { child.kill('SIGKILL') } catch {} }
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    child.once('error', error => { failure = String(error) })
    child.once('close', (code, signal) => {
      options.signal?.removeEventListener('abort', abort)
      resolve({ code, signal, detail: failure ?? (stderr.trim() || undefined) })
    })
  })
}

/**
 * Resolve a path without assuming Node can classify every Windows junction as a symlink.
 *
 * Node's JavaScript realpath walks lstat/readlink, which does not follow the `\??\Global\...`
 * junction substitute names Node 24.22.3's fs.symlinkSync can write on some machines. The native
 * binding uses GetFinalPathNameByHandleW and still resolves them; keep the JavaScript fallback for
 * platforms without a native implementation.
 */
function resolvedPath(path) {
  try { return realpathSync.native(path) } catch { /* fall through */ }
  try { return realpathSync(path) } catch { /* fall through */ }
  return undefined
}

/** Node module directories searched from a real package location upward. */
function moduleParents(packageDir) {
  const found = []
  let current = resolvedPath(packageDir) ?? packageDir
  for (let directory = dirname(current); directory !== dirname(directory); directory = dirname(directory)) {
    if (basename(directory) === 'node_modules') found.push(directory)
  }
  return [...new Set(found)]
}

function dependencyDirectory(name, packageDir, runtimeDir) {
  const candidates = [join(packageDir, 'node_modules', name)]
  const realPackage = resolvedPath(packageDir)
  if (realPackage !== undefined) {
    candidates.push(join(realPackage, 'node_modules', name))
    for (const parent of moduleParents(realPackage)) candidates.push(join(parent, name))
  }
  candidates.push(join(runtimeDir, 'node_modules', name))
  return candidates.find(path => existsSync(join(path, 'package.json')))
}

/** Whether the dependency closure Node will resolve from `install.js` is intact. */
export function dependencyClosureComplete(packageDir, runtimeDir, seen = new Set()) {
  const key = resolvedPath(packageDir) ?? packageDir
  if (seen.has(key)) return true
  const nextSeen = new Set(seen)
  nextSeen.add(key)
  let dependencies
  try {
    dependencies = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).dependencies
  } catch {
    return false
  }
  if (dependencies === undefined) return true
  if (typeof dependencies !== 'object' || dependencies === null || Array.isArray(dependencies)) return false
  for (const name of Object.keys(dependencies)) {
    const directory = dependencyDirectory(name, packageDir, runtimeDir)
    if (directory === undefined || !dependencyClosureComplete(directory, runtimeDir, nextSeen)) return false
  }
  return true
}

function pathInside(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function normalizeWindowsLinkTarget(target) {
  if (target.startsWith('\\\\?\\UNC\\')) return `\\\\${target.slice(8)}`
  if (target.startsWith('\\\\?\\')) return target.slice(4)
  if (target.startsWith('\\??\\UNC\\')) return `\\\\${target.slice(8)}`
  if (target.startsWith('\\??\\Global\\')) return target.slice(11)
  if (target.startsWith('\\??\\')) return target.slice(4)
  if (/^Global\\[A-Za-z]:\\/.test(target)) return target.slice(7)
  return target
}

/** Windows paths are case-insensitive and accept either separator. */
function sameWindowsPath(left, right) {
  return resolve(left).toLowerCase() === resolve(right).toLowerCase()
}

/** Whether a Windows link can be read back by Node as the junction it is meant to be. */
function windowsJunctionUsable(linkPath, target) {
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return false
    const rawTarget = normalizeWindowsLinkTarget(readlinkSync(linkPath))
    if (!isAbsolute(rawTarget) || !sameWindowsPath(resolve(rawTarget), target)) return false
    const actual = resolvedPath(linkPath)
    return actual !== undefined && sameWindowsPath(actual, resolvedPath(target) ?? resolve(target))
  } catch {
    return false
  }
}

function linkEntryExists(path) {
  try { lstatSync(path); return true } catch { return false }
}

function removeLinkOnly(path) {
  try { unlinkSync(path); return } catch { /* a Windows junction can require rmdir */ }
  rmdirSync(path)
}

/**
 * Create a Windows junction and verify Node can read it back.
 *
 * `fs.symlinkSync(..., 'junction')` is the fast path. On some Node 24.22.3 Windows installations it
 * writes a `\??\Global\...` substitute name instead of `\??\...`; lstat() then does not report a
 * symlink, readlink() fails with EINVAL and realpath() does not follow it. Replace such a link
 * with one made by the OS `mklink /J`, which produces the form Node reads, and verify that too.
 */
export function createWindowsDirectoryJunction(target, linkPath, useSystemCommand = false) {
  if (!useSystemCommand) {
    try {
      symlinkSync(target, linkPath, 'junction')
      if (windowsJunctionUsable(linkPath, target)) return
    } catch { /* fall through to the OS command */ }
    if (linkEntryExists(linkPath)) removeLinkOnly(linkPath)
  }
  const command = 'mklink /J "%DSH_BROWSER_JUNCTION_LINK%" "%DSH_BROWSER_JUNCTION_TARGET%"'
  const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', command], {
    env: { ...process.env, DSH_BROWSER_JUNCTION_LINK: linkPath, DSH_BROWSER_JUNCTION_TARGET: target },
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim()
    throw new Error(`cannot create directory junction ${linkPath} -> ${target}${detail === '' ? '' : `: ${detail.slice(-512)}`}`)
  }
  if (!windowsJunctionUsable(linkPath, target)) {
    throw new Error(`the directory junction ${linkPath} -> ${target} is not readable as a link by Node`)
  }
}

/**
 * A junction Node's lstat/Dirent failed to classify as a symlink is still a reparse point. Use the
 * native final path to notice the difference, then let fsutil confirm it and report its target.
 */
function windowsReparsePointTarget(path) {
  const result = spawnSync('fsutil.exe', ['reparsepoint', 'query', path], { encoding: 'utf8', windowsHide: true })
  if (result.status !== 0 || typeof result.stdout !== 'string') return undefined
  for (const marker of ['\\??\\', '\\\\?\\']) {
    const start = result.stdout.indexOf(marker)
    if (start === -1) continue
    const raw = result.stdout.slice(start).split(/\r?\n/, 1)[0].trim()
    const target = normalizeWindowsLinkTarget(raw)
    if (isAbsolute(target)) return target
  }
  return undefined
}

function undetectedWindowsJunction(path) {
  if (process.platform !== 'win32') return undefined
  let finalPath
  try { finalPath = realpathSync.native(path) } catch {
    // After the move a staging-absolute junction dangles, so the native final path throws; the
    // reparse point still reports the old substitute name this rewrite needs.
    return windowsReparsePointTarget(path)
  }
  if (sameWindowsPath(finalPath, path)) return undefined
  return windowsReparsePointTarget(path)
}

/**
 * Remove a tree without ever recursing through a Windows directory reparse point. Node's rmSync
 * treats a junction it misclassified as an ordinary directory as a directory, which would delete
 * the junction's target; non-recursive removal drops the link only.
 */
function removeTreeSafely(path) {
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      // A dangling Global-namespaced junction is invisible to lstat but still occupies its
      // directory entry. Drop the reparse point so its parent can be removed.
      if (process.platform === 'win32' && windowsReparsePointTarget(path) !== undefined) removeLinkOnly(path)
      return
    }
    throw error
  }
  if (info.isSymbolicLink()) { removeLinkOnly(path); return }
  if (info.isDirectory()) {
    if (undetectedWindowsJunction(path) !== undefined) { removeLinkOnly(path); return }
    for (const name of readdirSync(path)) removeTreeSafely(join(path, name))
    rmdirSync(path)
    return
  }
  unlinkSync(path)
}

function collectMovedLinks(directory, oldRoot, newRoot, links = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    let rawTarget
    if (entry.isSymbolicLink()) {
      try {
        rawTarget = readlinkSync(path)
      } catch (error) {
        // A Global-namespaced junction can look like a symlink to Dirent while readlink throws
        // EINVAL. Recover its target from the reparse point before giving up.
        rawTarget = undetectedWindowsJunction(path)
        if (rawTarget === undefined) throw error
      }
      if (!isAbsolute(rawTarget)) continue
    } else if (entry.isDirectory()) {
      const target = undetectedWindowsJunction(path)
      if (target === undefined) {
        collectMovedLinks(path, oldRoot, newRoot, links)
        continue
      }
      rawTarget = target
    } else {
      continue
    }
    const target = resolve(normalizeWindowsLinkTarget(rawTarget))
    if (!pathInside(oldRoot, target)) continue
    const movedTarget = join(newRoot, relative(oldRoot, target))
    // The move happened first: `path` is already the link's final location and the target's
    // directory type must be read at its new (existing) location, not the removed staging path.
    const type = process.platform === 'win32' && statSync(movedTarget).isDirectory() ? 'junction' : undefined
    // Windows junctions require an absolute target; POSIX links can stay location-independent.
    const rewrittenTarget = process.platform === 'win32' ? movedTarget : (relative(dirname(path), movedTarget) || '.')
    links.push({ path, target: rewrittenTarget, type })
  }
  return links
}

export function rewriteMovedLinks(directory, oldRoot, newRoot) {
  for (const link of collectMovedLinks(directory, oldRoot, newRoot)) {
    removeLinkOnly(link.path)
    if (link.type === 'junction') createWindowsDirectoryJunction(link.target, link.path)
    else symlinkSync(link.target, link.path, link.type)
  }
}

export function moveStagedModules(stagingDir, runtimeDir) {
  const stagedModules = join(stagingDir, 'node_modules')
  const modulesDir = join(runtimeDir, 'node_modules')
  const targetPkg = join(modulesDir, 'electron')
  const backupDir = join(runtimeDir, `.node_modules-previous-${process.pid}-${randomUUID()}`)
  let backedUp = false
  let moved = false
  try {
    if (existsSync(modulesDir)) {
      renameSync(modulesDir, backupDir)
      backedUp = true
    }
    renameSync(stagedModules, modulesDir)
    moved = true
    // Windows junctions require their target to exist, so rewrite only after the move. The old
    // staging paths no longer exist; every final link now lives under modulesDir.
    rewriteMovedLinks(modulesDir, stagedModules, modulesDir)
    if (!dependencyClosureComplete(targetPkg, runtimeDir)) {
      throw new Error(`the moved Electron package at ${targetPkg} has an incomplete dependency closure`)
    }
  } catch (error) {
    if (moved) removeTreeSafely(modulesDir)
    if (backedUp && existsSync(backupDir)) renameSync(backupDir, modulesDir)
    throw error
  }
  // The replacement is installed and verified. Backup cleanup is best-effort and must not
  // roll back a good runtime when a leftover file is locked.
  try { removeTreeSafely(backupDir) } catch { /* best-effort cleanup */ }
}

/**
 * Ensure the lightweight electron wrapper exists below `runtimeDir` and return its package path.
 * Throws with a user-readable reason; callers own how that reason is presented.
 */
export async function ensureElectronWrapperPackage(options) {
  const override = options.override
  if (override !== undefined) {
    if (!override || !isAbsolute(override)) {
      throw new Error('An absolute external electron package directory is required when DSH_BROWSER_ELECTRON_PACKAGE is set.')
    }
    return override
  }
  const runtimeDir = options.runtimeDir
  const targetPkg = join(runtimeDir, 'node_modules', 'electron')
  if (existsSync(join(targetPkg, 'install.js')) && dependencyClosureComplete(targetPkg, runtimeDir)) return targetPkg
  mkdirSync(runtimeDir, { recursive: true })
  const stagingDir = join(runtimeDir, `.staging-${process.pid}-${randomUUID()}`)
  mkdirSync(stagingDir, { recursive: true })
  const spec = `electron@${options.version}`
  const manager = resolvePackageManager(options.env, options.execPath, options.platform)
  if (manager === undefined) {
    rmSync(stagingDir, { recursive: true, force: true })
    throw new Error(`cannot fetch ${spec}: neither npm nor a usable pnpm is available; use Settings → Browser → Readiness after installing a package manager, or set DSH_BROWSER_ELECTRON_PACKAGE`)
  }
  try {
    const outcome = await spawnPackageManager(manager, installArguments(manager, stagingDir, spec, options.platform ?? process.platform), {
      env: options.env,
      signal: options.signal,
      stdio: options.stdio,
    })
    if (outcome.code !== 0) {
      throw new Error(`${manager.label} could not fetch ${spec} (${outcome.signal ? `signal ${outcome.signal}` : `exit ${String(outcome.code)}`})${outcome.detail ? `: ${outcome.detail}` : ''}`)
    }
    const stagedPkg = join(stagingDir, 'node_modules', 'electron')
    if (!existsSync(join(stagedPkg, 'install.js'))) {
      throw new Error(`downloaded ${spec} package is missing install.js`)
    }
    moveStagedModules(stagingDir, runtimeDir)
    return targetPkg
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
}
