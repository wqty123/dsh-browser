import { BROWSER_PROFILE_DIR, MAINTENANCE_PLAN_MAX_AGE_MS, MAINTENANCE_PROCESS_TIMEOUT_MS, MAINTENANCE_RESULT_CACHE_MS } from '../../assets/browser-policy.mjs'
/** User-requested Desktop maintenance (Windows and macOS), coordinated outside the Desktop process tree. */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, open, readFile, readdir, stat as statAsync, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareBridgeMaintenance } from './bridge-maintenance.ts'
import { launchMaintenanceBroker, type MaintenanceBrokerOptions, type MaintenanceBrokerResult } from './maintenance-broker.ts'
import { runMaintenanceLifecycle, type MaintenanceState } from './maintenance-lifecycle.ts'
import { defaultInstallerPath, runBridgeAction, waitForRestartedBridge, type BridgeActionResult, type HostPatchResult } from './bridge-install.ts'
import { desktopPaths, readAsarFile, readDesktopIdentity } from './desktop-identity.ts'
import { dshHome } from '../host/paths.ts'
import { encodePowerShellScript, windowsPowerShellPath } from './windows-system.ts'
import { renameMaintenanceFile } from '../../desktop-bridge/maintenance-files.mjs'
import { isDesktopExecutable } from '../../desktop-bridge/desktop-processes.mjs'
import { installedProfileExtension, repairProfileExtension, reconcileProfile, profileDependencySpec, profileRuntimeDirectory, MAIN_EXTENSION_NAME, type InstalledExtension } from './profile-extension.ts'
import { withProfileCheckpoint } from './profile-checkpoint.ts'
import { runProfileCommand } from './profile-command.ts'
import { cleanProfileResidue, inspectProfileResidue, profileDependencyAbsent } from './profile-residue.ts'
import { tauriLauncherExecutable, tauriRuntimeExecutable, tauriRuntimeMainScript } from './tauri-host.ts'
import { MAINTENANCE_WORKER_COMMAND, desktopProcesses, executableProcesses, execute, terminateDesktopProcesses, waitForDesktopExit, waitForDesktopExitOrTerminate, type DesktopProcess } from './maintenance-processes.ts'
export { identifyDesktopProcesses, identifyExecutableProcesses, waitForDesktopExit, waitForDesktopExitOrTerminate } from './maintenance-processes.ts'

const { applyHostPatch, hostPatchStatus, restoreHostPatch }: {
  applyHostPatch: (packages: string | readonly string[]) => HostPatchResult
  hostPatchStatus: (packages: string | readonly string[], options?: { fs: object }) => HostPatchResult
  restoreHostPatch: (packages: string | readonly string[]) => HostPatchResult
} = await import(new URL('../../dsh-host-patch/apply.mjs', import.meta.url).href)
const { stripLegacyBridge }: { stripLegacyBridge: (text: string) => string | undefined } = await import(new URL('../../dsh-host-patch/legacy-bridge.mjs', import.meta.url).href)

export interface AutomaticMaintenanceJob extends MaintenanceState { readonly id: string; readonly workerPid?: number; readonly workerPipe?: string; readonly startedAt?: string }
export interface AutomaticMaintenanceOptions {
  readonly locale?: 'zh' | 'en'
}
interface AutomaticPlan {
  readonly version: 1
  readonly id: string
  readonly action: 'reinstall' | 'uninstall'
  /** Undefined in the Desktop plans written before Tauri maintenance existed. */
  readonly surface?: 'desktop-bridge' | 'tauri-host'
  readonly root: string
  /** Tauri only: the electron-rs runtime to patch and the outer application launcher to restart. */
  readonly runtime?: string
  readonly launcher?: string
  readonly nodePath: string
  readonly electronNode: boolean
  readonly home: string
  readonly directory: string
  readonly target: DesktopProcess
  readonly createdAt: string
  readonly locale?: 'zh' | 'en'
  readonly dependency: string
  readonly nestedResidue?: readonly string[]
}

export class ReinstallPreflightError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

function archiveExists(path: string): boolean {
  const runtime = process as NodeJS.Process & { noAsar?: boolean }
  const previous = runtime.noAsar
  runtime.noAsar = true
  try { return existsSync(path) } finally { runtime.noAsar = previous }
}

function patchDirectories(root: string): string[] {
  const app = join(desktopPaths(root).resources, 'app')
  return [app, join(app, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-client-ui-sidebar-right')]
}

function validateCliBackup(path: string, kind: 'host' | 'shim'): void {
  const backup = path + '.before-bridge'
  if (!existsSync(backup)) return
  if (![path, backup].every(file => fs.lstatSync(file).isFile() && !fs.lstatSync(file).isSymbolicLink())) {
    throw new ReinstallPreflightError('REINSTALL_BACKUP_CONFLICT', 'A CLI restore baseline is not a regular file.')
  }
  const original = readFileSync(backup, 'utf8'), current = readFileSync(path, 'utf8')
  if (current === original) return
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  let expected: string
  if (kind === 'host') {
    const call = /^(\t)await runDesktopCli\(((?:runtimeDir, )?)join\(dirname\(runtimeArchivePath\(runtimeDir\) \?\? runtimeDir\), "runtime"\)\);$/m.exec(original)
    if (call === null) throw new ReinstallPreflightError('REINSTALL_BACKUP_CONFLICT', 'The CLI differs from its recognized restore baseline.')
    expected = original.replace(call[0], () => [
      '\t// dsh-builtin-browser: recognize an unpacked `app` directory as the app root,',
      '\t// so an installation whose app.asar was moved aside still finds its runtime.',
      '\tconst cliOwnerDir = dirname(runtimeDir);',
      '\tconst cliSupportRoot = basename(cliOwnerDir) === "app" || basename(cliOwnerDir) === "app.asar" ? dirname(cliOwnerDir) : cliOwnerDir;',
      `\tawait runDesktopCli(${call[2]}join(cliSupportRoot, "runtime"));`,
    ].join(eol))
  } else {
    const injection = [
      'rem dsh-builtin-browser: resolve the app directory (resources\\app when the bridge is installed,',
      'rem resources\\app.asar on a stock installation).',
      'set "DSH_APP=%~dp0..\\..\\..\\app"',
      'if not exist "%DSH_APP%\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" set "DSH_APP=%~dp0..\\..\\..\\app.asar"',
    ].join(eol)
    const setLocal = /^.*setlocal.*$/m.exec(original)
    expected = (setLocal === null ? injection + eol + original : original.replace(setLocal[0], () => setLocal[0] + eol + injection))
      .replace(/%~dp0(?:\.\.\\)+app\.asar\\dsh\\/, () => '%DSH_APP%\\dsh\\')
  }
  if (current !== expected) throw new ReinstallPreflightError('REINSTALL_BACKUP_CONFLICT', 'The CLI differs from its recognized restore baseline.')
}

/** Inspect the archive Electron will load, never a leftover extraction beside it. */
export function inspectReinstallHost(root: string): ReturnType<typeof hostPatchStatus> {
  const identity = readDesktopIdentity(root)
  if (!identity.ok) throw new ReinstallPreflightError('REINSTALL_DESKTOP_INVALID', identity.reason)
  const archive = join(desktopPaths(root).resources, 'app.asar')
  if (archiveExists(archive) && existsSync(archive + '.before-bridge')) {
    throw new ReinstallPreflightError('REINSTALL_BACKUP_CONFLICT', 'Both the Desktop archive and its restore baseline exist.')
  }
  if (identity.layout === 'unpacked') return hostPatchStatus(patchDirectories(root))
  const app = patchDirectories(root)[0]!
  const archiveFile = (path: fs.PathLike): Buffer | undefined => readAsarFile(archive, relative(app, String(path)).split('\\').join('/'))
  const snapshot = {
    ...fs,
    realpathSync: (path: fs.PathLike) => resolve(String(path)),
    readFileSync: (path: fs.PathLike) => {
      const content = archiveFile(path)
      if (content === undefined) throw new Error(`Missing or unreadable archive entry: ${relative(app, String(path))}`)
      return content.toString('utf8')
    },
    existsSync: (path: fs.PathLike) => archiveFile(path) !== undefined,
    lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
    statSync: () => ({ mode: 0o644 }),
  }
  return hostPatchStatus(patchDirectories(root), { fs: snapshot })
}

/** Entirely read-only: a missing dependency never creates a lock, plan or replacement source. */
export async function preflightReinstall(root: string, home: string): Promise<string> {
  let dependency: string
  try { dependency = await profileDependencySpec(home) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ReinstallPreflightError('REINSTALL_DEPENDENCY_MISSING', 'The Desktop profile has no dependency specification to reinstall.')
    throw error
  }
  if (/^(?:file|link):/.test(dependency)) {
    const path = resolve(home, 'profiles', 'desktop', dependency.slice(dependency.indexOf(':') + 1))
    try { fs.accessSync(path, fs.constants.R_OK) } catch {
      throw new ReinstallPreflightError('REINSTALL_DEPENDENCY_UNAVAILABLE', 'The captured local dependency source is not readable.')
    }
    const installed = join(home, 'profiles', 'desktop', 'node_modules', MAIN_EXTENSION_NAME)
    if (existsSync(installed)) {
      const source = fs.realpathSync(path)
      const owner = fs.lstatSync(installed).isSymbolicLink() ? resolve(home, 'profiles', 'desktop', 'node_modules') : fs.realpathSync(installed)
      if (source === owner || inside(owner, source)) throw new ReinstallPreflightError('REINSTALL_DEPENDENCY_UNSAFE', 'The captured dependency source would be deleted by plugin removal.')
    }
  }
  await inspectProfileResidue(home)
  const status = inspectReinstallHost(root)
  if (status.status !== 'absent' && status.status !== 'applied') throw new ReinstallPreflightError('REINSTALL_HOST_CONFLICT', status.reason ?? status.status)
  const cli = 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'
  const archive = join(desktopPaths(root).resources, 'app.asar')
  if (status.status === 'applied' && (archiveExists(archive) || ![
    join(desktopPaths(root).resources, 'app', 'lib', 'main.js'), join(desktopPaths(root).resources, 'app', 'lib', 'preload-app.cjs'),
    join(patchDirectories(root)[1]!, 'lib', 'client.js'),
  ].every(path => existsSync(path + '.before-dsh-host-patch')))) {
    throw new ReinstallPreflightError('REINSTALL_BACKUP_CONFLICT', 'An applied host patch has no usable external restore baseline.')
  }
  if (archiveExists(archive) ? readAsarFile(archive, cli) === undefined : !existsSync(join(desktopPaths(root).resources, 'app', cli))) {
    throw new ReinstallPreflightError('REINSTALL_CLI_MISSING', 'The authoritative Desktop CLI is missing or unreadable.')
  }
  validateCliBackup(join(desktopPaths(root).resources, 'runtime', 'cli', 'bin', 'dsh.cmd'), 'shim')
  if (!archiveExists(archive)) validateCliBackup(join(desktopPaths(root).resources, 'app', cli), 'host')
  const main = join(desktopPaths(root).resources, 'app', 'lib', 'main.js')
  if (!archiveExists(join(desktopPaths(root).resources, 'app.asar')) && existsSync(main + '.before-bridge')) {
    const original = readFileSync(main + '.before-bridge', 'utf8')
    const current = readFileSync(existsSync(main + '.before-dsh-host-patch') ? main + '.before-dsh-host-patch' : main, 'utf8')
    if ((stripLegacyBridge(current) ?? current) !== original) {
      throw new ReinstallPreflightError('REINSTALL_BACKUP_CONFLICT', 'The legacy bridge differs from its restore baseline.')
    }
  }
  if (!archiveExists(archive) && existsSync(archive + '.before-bridge')) {
    const preserved = readAsarFile(archive + '.before-bridge', 'lib/main.js')
    const current = readFileSync(existsSync(main + '.before-dsh-host-patch') ? main + '.before-dsh-host-patch' : main, 'utf8')
    if (preserved === undefined || preserved.toString('utf8') !== (stripLegacyBridge(current) ?? current)) {
      throw new ReinstallPreflightError('REINSTALL_BACKUP_CONFLICT', 'The preserved archive belongs to different Desktop bytes.')
    }
  }
  await profileRuntimeDirectory(root)
  return dependency
}

/** Copy only shipped runtime files; the running worker and installer survive profile removal. */
export async function stageReinstallRuntime(directory: string, source = fileURLToPath(new URL('../../', import.meta.url))): Promise<string> {
  const destination = join(directory, 'runtime')
  const packageDirectory = fs.realpathSync(source)
  const parent = fs.realpathSync(directory)
  if (parent === packageDirectory || inside(packageDirectory, parent)) throw new Error('Reinstall runtime must be staged outside the removed package')
  await mkdir(destination, { mode: 0o700 })
  for (const name of ['lib', 'assets', 'desktop-bridge', 'dsh-host-patch', 'package.json']) {
    await cp(join(packageDirectory, name), join(destination, name), { recursive: true, dereference: true, errorOnExist: true, force: false })
  }
  return join(destination, 'lib', 'browser-electron', 'automatic-maintenance.js')
}

export interface ReinstallSteps {
  readonly remove: () => Promise<BridgeActionResult>
  readonly absent: () => Promise<boolean>
  readonly revert: () => Promise<BridgeActionResult>
  readonly hostAbsent: () => boolean
  readonly apply: () => Promise<BridgeActionResult>
  readonly add: () => Promise<BridgeActionResult>
}

/** Called under the automatic job lock, only after the closed-process barrier. */
export async function runReinstallTransaction(steps: ReinstallSteps, action: 'reinstall' | 'uninstall' = 'reinstall'): Promise<BridgeActionResult> {
  const removed = await steps.absent() ? undefined : await steps.remove()
  if (removed && !removed.ok) throw new Error(`REINSTALL_REMOVE_FAILED: ${removed.output}`)
  if (!await steps.absent()) throw new Error('REINSTALL_REMOVE_FAILED: profile dependency remains installed')
  const wasAbsent = steps.hostAbsent()
  const reverted = await steps.revert()
  if (!reverted.ok && !(wasAbsent && steps.hostAbsent() && reverted.code === 1 && /^nothing to revert in /m.test(reverted.output)
    && !/error|refus|incomplete|EACCES|EPERM/i.test(reverted.output))) throw new Error(`REINSTALL_REVERT_FAILED: ${reverted.output}`)
  if (!steps.hostAbsent()) throw new Error('REINSTALL_REVERT_FAILED: host patch is still present')
  // uninstall stops here on purpose: the machine is now free of the bridge and of the host patch,
  // which is the only exit a user has when the desktop integration itself is the problem (#126).
  if (action === 'uninstall') {
    return { ...reverted, output: [removed?.output, reverted.output].filter(Boolean).join('\n').slice(-20_000) }
  }
  const applied = await steps.apply()
  if (!applied.ok || applied.hostPatch?.status !== 'applied') throw new Error(`REINSTALL_APPLY_FAILED: ${applied.output}`)
  const added = await steps.add()
  if (!added.ok) throw new Error(`REINSTALL_ADD_FAILED: ${added.output}`)
  return { ...added, hostPatch: applied.hostPatch, output: [removed?.output, reverted.output, applied.output, added.output].filter(Boolean).join('\n').slice(-20_000) }
}

const terminal = new Set(['completed', 'failed', 'cancelled'])
/** A recorded worker id that no longer exists means its non-terminal job died rather than runs. */
function maintenanceWorkerAlive(workerPid: unknown): boolean {
  const pid = Number(workerPid)
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try { process.kill(pid, 0); return true } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
/**
 * Whether the last job needs the user's retry instead of silently staying where it died.
 * A failed or cancelled job is always retryable; so is one whose worker vanished mid-flight —
 * its phase still says "closing", but nothing is running and no answer will ever arrive. The
 * maintenance GET publishes this so the panel and the sidebar banner can say "bridge not
 * applied — retry" instead of a cancelled job looking like a finished one.
 */
export function maintenanceRetryable(job: AutomaticMaintenanceJob | undefined): boolean {
  if (job === undefined) return false
  if (terminal.has(job.phase)) return job.phase !== 'completed'
  return !maintenanceWorkerAlive(job.workerPid)
}

const MAINTENANCE_PIPE_PREFIX = '\\\\.\\pipe\\dsh-browser-maint-'
const MAINTENANCE_PIPE_PROBE_MS = 1000

/** The liveness pipe the worker holds open for the job's life; the OS closes it when the worker dies. */
export function maintenanceWorkerPipeName(home: string, jobId: string): string {
  return `${MAINTENANCE_PIPE_PREFIX}${createHash('sha256').update(home).digest('hex').slice(0, 16)}-${jobId}`
}

function maintenancePipeAnswers(name: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect(name)
    const done = (alive: boolean): void => { clearTimeout(timer); socket.destroy(); resolve(alive) }
    const timer = setTimeout(() => done(true), MAINTENANCE_PIPE_PROBE_MS)
    socket.once('connect', () => done(true))
    socket.once('error', error => {
      const code = (error as NodeJS.ErrnoException).code
      done(code !== 'ENOENT' && code !== 'ECONNREFUSED')
    })
  })
}

/**
 * Windows reuses PIDs quickly, so a live PID alone cannot prove the worker still runs: the pipe
 * the worker published in its state is what identifies it. A job written before the pipe existed
 * keeps the PID-only check — its worker never published one.
 */
export async function maintenanceWorkerAliveLive(job: AutomaticMaintenanceJob | undefined): Promise<boolean> {
  if (job === undefined || !maintenanceWorkerAlive(job.workerPid)) return false
  if (process.platform !== 'win32') return true
  if (typeof job.workerPipe !== 'string' || !job.workerPipe.startsWith(MAINTENANCE_PIPE_PREFIX)) return true
  return maintenancePipeAnswers(job.workerPipe)
}

/** maintenanceRetryable with the pipe-backed liveness check; use where the call can be async. */
export async function maintenanceRetryableLive(job: AutomaticMaintenanceJob | undefined): Promise<boolean> {
  if (job === undefined) return false
  if (terminal.has(job.phase)) return job.phase !== 'completed'
  return !(await maintenanceWorkerAliveLive(job))
}
const workerPath = fileURLToPath(new URL('./automatic-maintenance.js', import.meta.url))
const quitPath = fileURLToPath(new URL('../../desktop-bridge/request-desktop-quit.ps1', import.meta.url))
const tauriQuitPath = fileURLToPath(new URL('../../desktop-bridge/request-tauri-quit.ps1', import.meta.url))
const progressPath = fileURLToPath(new URL('../../desktop-bridge/maintenance-progress.ps1', import.meta.url))
const delay = async (ms: number): Promise<void> => await new Promise(resolve => setTimeout(resolve, ms))

/** A swallowed maintenance write still deserves one line of diagnostics; it never changes the answer. */
function reportMaintenanceFailure(label: string, error: unknown): void {
  console.error(`[dsh-browser maintenance] ${label}: ${String(error)}`)
}

function homePath(): string { return resolve(dshHome()) }
function basePath(home = homePath()): string { return join(home, BROWSER_PROFILE_DIR, 'maintenance') }
function inside(base: string, path: string): boolean {
  const part = relative(base, path)
  return part !== '' && !isAbsolute(part) && part !== '..' && !part.startsWith('..\\') && !part.startsWith('../')
}
/** Platforms whose Desktop can be quit, patched and reopened by the independent worker. */
export function automaticMaintenanceSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}
/** Same-path comparison: case-insensitive on Windows, by on-disk spelling elsewhere (APFS may be either). */
function samePath(a: string, b: string): boolean {
  return isDesktopExecutable(a, b)
}
function requireLiveDesktop(): void {
  if (!automaticMaintenanceSupported()) throw new Error('automatic bridge maintenance requires DSH Desktop on Windows or macOS')
  if (process.env.DSH_BROWSER_TEST === '1' || process.env.NODE_TEST_CONTEXT !== undefined) {
    throw new Error('automatic Desktop maintenance is forbidden in a test process')
  }
}
function tauriLayout(target: { readonly runtime: string; readonly root: string }): { readonly executable: string; readonly launcher: string; readonly runtime: string; readonly root: string } {
  const runtime = resolve(target.runtime)
  const executable = tauriRuntimeExecutable(runtime)
  if (executable === undefined) throw new Error('cannot identify the running DSH Tauri runtime executable')
  return { executable, launcher: tauriLauncherExecutable(resolve(target.root)), runtime, root: resolve(target.root) }
}

function isTauriCarrierProcess(command: string): boolean {
  return /(?:^|\s)--input-type=module(?:\s|$)/i.test(command) && /(?:^|\s)--eval=import\('data:text\/javascript;base64,/i.test(command)
}

/** The Tauri application tree: outer launcher, electron-rs GUI, Chromium helpers and its Node-mode Harness core. */
export function isTauriHostProcess(p: DesktopProcess, layout: { readonly executable: string; readonly launcher: string; readonly runtime: string }): boolean {
  return samePath(p.path, layout.launcher) || isTauriRuntimeMain(p, layout)
    || /(?:^|\s)--type(?:=|\s)/i.test(p.command) || isTauriCarrierProcess(p.command)
}

async function tauriHostProcesses(layout: { readonly executable: string; readonly launcher: string; readonly runtime: string }): Promise<DesktopProcess[]> {
  const rows = await executableProcesses([layout.executable, layout.launcher], MAINTENANCE_WORKER_COMMAND)
  return rows.filter(p => isTauriHostProcess(p, layout))
}

function commandCarriesPath(command: string, path: string): boolean {
  const escaped = path.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
  const normalized = command.replaceAll('\\\\?\\', '')
  return new RegExp(`(?:^|\\s)"?${escaped}"?(?:\\s|$)`, 'i').test(normalized)
}

/** electron-rs launches its GUI main as `<binary> <runtime>/main.cjs --port ...`; helpers never carry that script. */
function isTauriRuntimeMain(processRow: DesktopProcess, layout: { readonly executable: string; readonly runtime: string }): boolean {
  return samePath(processRow.path, layout.executable) && !/(?:^|\s)--type(?:=|\s)/i.test(processRow.command)
    && commandCarriesPath(processRow.command, tauriRuntimeMainScript(layout.runtime))
}

/** The unresolved Tauri runtime patch preflight: only a clean absent/applied state is safe to rewrite. */
function preflightTauriMaintenance(runtime: string): string {
  const status = hostPatchStatus(runtime)
  if (status.status === 'absent' || status.status === 'applied') return `${status.status}: ${status.reason}`
  throw new ReinstallPreflightError('REINSTALL_HOST_CONFLICT',
    `the running DSH Tauri host has unresolved manual changes (${status.status}: ${status.reason}); restore the original files before automatic maintenance`)
}

async function processesForMaintenancePlan(plan: AutomaticPlan, includeHelpers = false): Promise<DesktopProcess[]> {
  if (plan.surface !== 'tauri-host') return await desktopProcesses(plan.root, includeHelpers)
  return await tauriHostProcesses({ executable: plan.target.path, launcher: plan.launcher as string, runtime: plan.runtime as string })
}

function maintainTauriHostPatch(action: 'install' | 'uninstall', runtime: string): BridgeActionResult {
  const outputs: string[] = []
  if (action === 'install') {
    if (hostPatchStatus(runtime).status === 'applied') {
      const removed = restoreHostPatch(runtime)
      if (removed.status !== 'absent') throw new Error(`REINSTALL_REMOVE_FAILED: ${removed.reason}`)
      outputs.push(`restore: ${removed.reason}`)
    }
    const applied = applyHostPatch(runtime)
    if (applied.status !== 'applied') throw new Error(`REINSTALL_ADD_FAILED: ${applied.reason}`)
    outputs.push(`apply: ${applied.reason}`)
    return { ok: true, code: 0, output: outputs.join('\n'), command: `dsh-host-patch apply ${runtime}`, hostPatch: applied }
  }
  const removed = restoreHostPatch(runtime)
  if (removed.status !== 'absent') throw new Error(`REINSTALL_REMOVE_FAILED: ${removed.reason}`)
  return { ok: true, code: 0, output: `restore: ${removed.reason}`, command: `dsh-host-patch restore ${runtime}`, hostPatch: removed }
}

async function waitForRestartedTauriRuntime(plan: AutomaticPlan): Promise<number> {
  const deadline = Date.now() + MAINTENANCE_PROCESS_TIMEOUT_MS
  while (Date.now() < deadline) {
    const rows = await processesForMaintenancePlan(plan, true)
    const main = rows.find(p => isTauriRuntimeMain(p, { executable: plan.target.path, runtime: plan.runtime as string }))
    if (main !== undefined) return main.pid
    await delay(250)
  }
  throw new Error('the restarted DSH Tauri runtime did not appear')
}

async function atomicJson(path: string, value: unknown, exclusive = false): Promise<void> {
  if (exclusive && existsSync(path)) {
    const error: NodeJS.ErrnoException = new Error(`EEXIST: ${path} already exists`)
    error.code = 'EEXIST'
    throw error
  }
  const temp = `${path}.${String(process.pid)}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  try { await renameMaintenanceFile(temp, path) } finally {
    await unlink(temp).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reportMaintenanceFailure('cannot remove maintenance temporary file', error)
    })
  }
}

export interface MaintenanceProgressOptions {
  readonly jobId: string
  readonly directory: string
  readonly locale?: 'zh' | 'en'
}
export interface MaintenanceProgressNotification {
  readonly started: boolean
  readonly at: string
  readonly pid?: number
  readonly error?: string
  readonly skipped?: boolean
}
export interface MaintenanceProgressDeps {
  readonly launch?: (options: MaintenanceBrokerOptions) => Promise<MaintenanceBrokerResult>
  readonly helperExists?: (path: string) => boolean
  readonly powershellPath?: () => string
  readonly closeStale?: (directory: string) => Promise<number>
}

/**
 * Close progress windows left behind by earlier jobs: a failed or cancelled window stays
 * open until its ten-minute timeout, so a later run supersedes it when its own window
 * starts rather than letting a stale "did not finish" outlive the job that replaces it.
 */
export async function closeStaleMaintenanceProgressWindows(
  directory: string,
  deps: { readonly execute?: typeof execute } = {},
): Promise<number> {
  const base = dirname(directory)
  const current = basename(directory)
  let entries: string[]
  try {
    entries = (await readdir(base, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name)
  } catch {
    return 0
  }
  const stale: { jobId: string; pid: number }[] = []
  for (const entry of entries) {
    if (entry === current || !/^(?:install|uninstall|reinstall)-[A-Za-z0-9]+$/.test(entry)) continue
    try {
      const record = JSON.parse(await readFile(join(base, entry, 'progress-notification.json'), 'utf8')) as {
        started?: unknown; pid?: unknown; jobId?: unknown
      }
      if (record?.started === true && record?.jobId === entry
        && typeof record?.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0)
        stale.push({ jobId: entry, pid: record.pid })
    } catch { /* a missing or half-written record is not actionable */ }
  }
  if (stale.length === 0 || process.platform !== 'win32') return 0
  const run = deps.execute ?? execute
  // A saved pid may have been reused by an unrelated app once its window closed, so kill only
  // a process whose own command line says it is THAT job's progress window.
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'maintenance-progress\\.ps1' } | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress`
  const answer = await run(windowsPowerShellPath(),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellScript(script)], 15_000).catch(() => undefined)
  let live: { ProcessId?: unknown; CommandLine?: unknown }[] = []
  try {
    const parsed = JSON.parse((answer?.stdout ?? '').replace(/^﻿/, '').trim()) as { ProcessId?: unknown; CommandLine?: unknown } | { ProcessId?: unknown; CommandLine?: unknown }[]
    live = Array.isArray(parsed) ? parsed : [parsed]
  } catch { live = [] }
  let closed = 0
  for (const window of stale) {
    const own = live.find(p => p.ProcessId === window.pid && typeof p.CommandLine === 'string'
      && (p.CommandLine.includes(`-JobId ${window.jobId}`) || p.CommandLine.includes(join(window.jobId, 'state.json'))))
    if (own === undefined) continue
    // Exit races are expected: the window may already be closing on its own timer.
    await run('taskkill', ['/F', '/T', '/PID', String(window.pid)], 15_000).catch(() => {})
    closed += 1
  }
  return closed
}

/** Data-only argv for the independent, read-only progress window. This function starts nothing. */
export function maintenanceProgressLaunchOptions(
  jobId: string,
  directory: string,
  locale: 'zh' | 'en' = 'zh',
  powershellPath = windowsPowerShellPath(),
): MaintenanceBrokerOptions {
  if (typeof jobId !== 'string' || !/^(?:install|uninstall|reinstall)-[A-Za-z0-9]+$/.test(jobId)
    || typeof directory !== 'string' || !isAbsolute(directory) || basename(directory) !== jobId
    || !['zh', 'en'].includes(locale)) throw new Error('invalid maintenance progress request')
  return {
    runtimePath: powershellPath,
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', progressPath,
      '-StatePath', join(directory, 'state.json'), '-JobId', jobId, '-Locale', locale],
    cwd: directory,
    environment: { ELECTRON_RUN_AS_NODE: undefined },
  }
}

/**
 * Attempt the optional window once per job, after commit and before requesting normal Desktop quit.
 * A missing helper, denied broker or diagnostic write cannot change the maintenance outcome.
 */
export async function startMaintenanceProgressNotification(
  options: MaintenanceProgressOptions,
  deps: MaintenanceProgressDeps = {},
): Promise<MaintenanceProgressNotification> {
  let directory: string | undefined
  let result: MaintenanceProgressNotification
  try {
    const request = maintenanceProgressLaunchOptions(options.jobId, options.directory, options.locale ?? 'zh',
      (deps.powershellPath ?? windowsPowerShellPath)())
    directory = options.directory
    try {
      const claim = await open(join(directory, 'progress-notification.claim'), 'wx', 0o600)
      await claim.close()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { started: false, skipped: true, at: new Date().toISOString() }
      throw error
    }
    if (!(deps.helperExists ?? existsSync)(progressPath)) throw new Error('the packaged maintenance progress window is unavailable')
    // A stale failure window from an earlier job must not outlive this run's window.
    await (deps.closeStale ?? closeStaleMaintenanceProgressWindows)(directory)
      .catch(error => reportMaintenanceFailure('cannot close a stale maintenance progress window', error))
    const launched = await (deps.launch ?? launchMaintenanceBroker)(request)
    result = { started: true, at: new Date().toISOString(), pid: launched.pid }
  } catch (error) {
    result = { started: false, at: new Date().toISOString(), error: String(error) }
  }
  if (directory !== undefined) {
    await atomicJson(join(directory, 'progress-notification.json'), { ...result, jobId: options.jobId })
      .catch(error => reportMaintenanceFailure('cannot write the progress notification', error))
  }
  return result
}
/** Last durable outcome survives both the settings page and the HTTP host restarting. */
export function readAutomaticMaintenance(home = homePath()): AutomaticMaintenanceJob | undefined {
  try {
    const base = basePath(home)
    const pointer = JSON.parse(readFileSync(join(base, 'latest.json'), 'utf8')) as { id?: unknown; directory?: unknown }
    if (typeof pointer.id !== 'string' || typeof pointer.directory !== 'string' || !inside(base, pointer.directory)
      || basename(pointer.directory) !== pointer.id) return undefined
    const state = JSON.parse(readFileSync(join(pointer.directory, 'state.json'), 'utf8')) as AutomaticMaintenanceJob
    if (state.id !== pointer.id || !['armed', 'closing', 'installing', 'restarting', 'verifying', ...terminal].includes(state.phase)
      || !['install', 'uninstall', 'reinstall'].includes(state.action) || !Number.isFinite(Date.parse(state.at))) return undefined
    return state
  } catch { return undefined }
}
/** A lock left behind by a killed worker never releases itself; clear only clearly stale ones. */
async function clearStaleLock(lockPath: string, home: string): Promise<boolean> {
  try {
    const info = await statAsync(lockPath)
    // Never touch a lock another request may still be preparing (concurrent start window).
    if (Date.now() - info.mtimeMs < MAINTENANCE_RESULT_CACHE_MS) return false
    const id = (await readFile(lockPath, 'utf8')).trim()
    if (!/^(?:install|uninstall|reinstall)-[A-Za-z0-9]+$/.test(id)) return false
    const prior = readAutomaticMaintenance(home)
    if (prior === undefined || prior.id !== id) return true
    if (terminal.has(prior.phase)) return true
    return !(await maintenanceWorkerAliveLive(prior))
  } catch (error) {
    reportMaintenanceFailure('cannot inspect a stale maintenance lock', error)
    return false
  }
}

async function releaseLock(plan: AutomaticPlan): Promise<void> {
  const lock = join(basePath(plan.home), 'active.lock')
  try { if ((await readFile(lock, 'utf8')).trim() === plan.id) await unlink(lock) } catch { /* no other job's lock is touched */ }
}

/** Validate the staged plan again in the independent process before it can request a quit. */
function validatePlan(value: unknown, path: string, now = Date.now()): AutomaticPlan {
  if (value === null || typeof value !== 'object') throw new Error('invalid automatic maintenance plan')
  const plan = value as Partial<AutomaticPlan>
  const created = typeof plan.createdAt === 'string' ? Date.parse(plan.createdAt) : NaN
  if (plan.version !== 1 || (plan.action !== 'reinstall' && plan.action !== 'uninstall')
    || typeof plan.dependency !== 'string' || plan.dependency.trim() === ''
    || typeof plan.id !== 'string' || !/^(?:reinstall|uninstall)-[A-Za-z0-9]+$/.test(plan.id)
    || ![plan.root, plan.home, plan.nodePath, plan.directory].every(p => typeof p === 'string' && isAbsolute(p))
    || typeof plan.electronNode !== 'boolean' || !Number.isFinite(created) || created > now || now - created > MAINTENANCE_PLAN_MAX_AGE_MS
    || (plan.locale !== undefined && !['zh', 'en'].includes(plan.locale))) {
    throw new Error('invalid or expired automatic maintenance plan')
  }
  const checked = plan as AutomaticPlan
  const tauri = checked.surface === 'tauri-host'
  if (checked.surface !== undefined && checked.surface !== 'desktop-bridge' && checked.surface !== 'tauri-host') {
    throw new Error('invalid automatic maintenance host')
  }
  if (!inside(basePath(checked.home), checked.directory) || dirname(checked.directory) !== basePath(checked.home)
    || basename(checked.directory) !== checked.id || checked.id.split('-')[0] !== checked.action
    || resolve(path) !== join(checked.directory, 'automatic.json')
    || (!tauri && !readDesktopIdentity(checked.root).ok)
    || (tauri && (typeof checked.runtime !== 'string' || !isAbsolute(checked.runtime) || typeof checked.launcher !== 'string' || !isAbsolute(checked.launcher)
      || !inside(checked.root, checked.runtime) || !samePath(checked.launcher, tauriLauncherExecutable(checked.root))))) {
    throw new Error('invalid automatic maintenance plan paths or target')
  }
  const expected = tauri ? tauriRuntimeExecutable(checked.runtime as string) : desktopPaths(checked.root).executable
  if (expected === undefined) throw new Error('invalid automatic maintenance runtime')
  const target = checked.target
  if (target === null || typeof target !== 'object' || !Number.isSafeInteger(target.pid) || target.pid <= 0
    || typeof target.path !== 'string' || !samePath(target.path, expected)
    || typeof target.command !== 'string' || /(?:^|\s)--type(?:=|\s)/i.test(target.command)
    || (tauri && !commandCarriesPath(target.command, tauriRuntimeMainScript(checked.runtime as string)))
    || typeof target.started !== 'string' || !Number.isFinite(Date.parse(target.started)) || Date.parse(target.started) > now) {
    throw new Error('invalid automatic maintenance target process')
  }
  return checked
}

/** Commit only the armed job after its accepted HTTP response has finished writing. */
export async function commitAutomaticMaintenance(jobId: string, home = homePath()): Promise<void> {
  if (typeof jobId !== 'string' || !/^(?:reinstall|uninstall)-[A-Za-z0-9]+$/.test(jobId)) throw new Error('invalid bridge maintenance job id')
  const state = readAutomaticMaintenance(home)
  if (state?.id !== jobId || state.phase !== 'armed' || !Number.isSafeInteger(state.workerPid) || Number(state.workerPid) <= 0) {
    throw new Error('the bridge maintenance job is no longer armed')
  }
  const directory = join(basePath(home), jobId)
  const planPath = join(directory, 'automatic.json')
  const plan = validatePlan(JSON.parse(await readFile(planPath, 'utf8')), planPath)
  if (plan.home !== resolve(home) || plan.action !== state.action || existsSync(join(directory, 'cancel.json'))) {
    throw new Error('the bridge maintenance job cannot be committed')
  }
  try {
    await atomicJson(join(directory, 'commit.json'), { id: jobId, workerPid: state.workerPid, at: new Date().toISOString() }, true)
  } catch (error) {
    // The worker is polling this file; cancel it at once instead of leaving a successful-looking
    // 202 to turn into a generic "not committed" twenty seconds later. An EEXIST is a duplicate
    // commit of an already-approved job, not a failure: cancelling it would abort good work.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      await atomicJson(join(directory, 'cancel.json'), { at: new Date().toISOString(), reason: String(error) }).catch(() => {})
    }
    throw error
  }
}

interface AutomaticMaintenanceArmRequest {
  readonly home: string
  readonly prepare: (base: string) => Promise<{ readonly directory: string; readonly nodePath: string; readonly electronNode: boolean }>
  readonly plan: {
    readonly dependency: string
    readonly root: string
    readonly target: DesktopProcess
    readonly surface?: 'desktop-bridge' | 'tauri-host'
    readonly runtime?: string
    readonly launcher?: string
    readonly nestedResidue?: readonly string[]
  }
}

/** Lock, stage, launch and arm one independent worker; the surface-specific starts only identify their host. */
function validateAutomaticMaintenanceRequest(action: 'reinstall' | 'uninstall', options: AutomaticMaintenanceOptions): void {
  requireLiveDesktop()
  if (action !== 'reinstall' && action !== 'uninstall') throw new Error('invalid bridge maintenance action')
  if (options.locale !== undefined && !['zh', 'en'].includes(options.locale)) throw new Error('invalid bridge maintenance locale')
}

async function armAutomaticMaintenance(action: 'reinstall' | 'uninstall', options: AutomaticMaintenanceOptions, request: AutomaticMaintenanceArmRequest): Promise<AutomaticMaintenanceJob> {
  validateAutomaticMaintenanceRequest(action, options)
  const home = request.home
  const base = basePath(home)
  await mkdir(base, { recursive: true, mode: 0o700 })
  const lockPath = join(base, 'active.lock')
  let lock
  try { lock = await open(lockPath, 'wx', 0o600) }
  catch {
    if (!(await clearStaleLock(lockPath, home))) throw new Error('bridge maintenance is already in progress')
    await unlink(lockPath).catch(error => reportMaintenanceFailure('cannot remove a stale maintenance lock', error))
    lock = await open(lockPath, 'wx', 0o600)
  }
  let plan: AutomaticPlan | undefined
  try {
    const prepared = await request.prepare(base)
    const id = basename(prepared.directory).replace(/^install-/, action === 'uninstall' ? 'uninstall-' : 'reinstall-')
    const directory = join(base, id)
    await renameMaintenanceFile(prepared.directory, directory)
    const stagedWorker = await stageReinstallRuntime(directory)
    await lock.writeFile(id + '\n')
    await lock.close()
    plan = { version: 1, id, action,
      ...request.plan.surface === undefined ? {} : { surface: request.plan.surface },
      dependency: request.plan.dependency, root: request.plan.root,
      ...request.plan.runtime === undefined ? {} : { runtime: request.plan.runtime },
      ...request.plan.launcher === undefined ? {} : { launcher: request.plan.launcher },
      nodePath: prepared.nodePath, electronNode: prepared.electronNode, home, directory, target: request.plan.target,
      createdAt: new Date().toISOString(),
      ...request.plan.nestedResidue === undefined ? {} : { nestedResidue: request.plan.nestedResidue },
      ...options.locale === undefined ? {} : { locale: options.locale } }
    const path = join(directory, 'automatic.json')
    await writeFile(path, JSON.stringify(plan, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await atomicJson(join(base, 'latest.json'), { id, directory })
    const launched = await launchMaintenanceBroker({ runtimePath: plan.nodePath,
      args: [...plan.electronNode ? ['--expose-internals'] : [], stagedWorker, '--automatic-maintenance', path], cwd: directory,
      environment: { DSH_HOME: home, ELECTRON_RUN_AS_NODE: plan.electronNode ? '1' : undefined, ELECTRON_NO_ASAR: '1' } })
    // WMI's return code proves creation only. The worker must actually load and publish its arm.
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      const state = readAutomaticMaintenance(home)
      if (state?.id === id && state.workerPid === launched.pid) {
        if (state.phase !== 'armed') throw new Error(state.error ?? 'the maintenance worker did not arm')
        return state
      }
      await delay(100)
    }
    throw new Error('the independent maintenance worker did not become ready')
  } catch (error) {
    await lock.close().catch(error => reportMaintenanceFailure('cannot close the maintenance lock', error))
    if (plan !== undefined) {
      await atomicJson(join(plan.directory, 'cancel.json'), { at: new Date().toISOString() })
        .catch(error => reportMaintenanceFailure('cannot stage the maintenance cancellation', error))
      await atomicJson(join(plan.directory, 'state.json'), { id: plan.id, action, phase: 'failed', ok: false, restarted: false,
        at: new Date().toISOString(), startedAt: plan.createdAt, error: String(error) })
        .catch(writeError => reportMaintenanceFailure('cannot record the failed maintenance state', writeError))
      await releaseLock(plan)
    } else { await unlink(lockPath).catch(error => reportMaintenanceFailure('cannot remove the unused maintenance lock', error)) }
    throw error
  }
}

/** Only the new, authenticated explicit-click endpoint calls this function. */
export async function startAutomaticMaintenance(action: 'reinstall' | 'uninstall', root: string, options: AutomaticMaintenanceOptions = {}): Promise<AutomaticMaintenanceJob> {
  validateAutomaticMaintenanceRequest(action, options)
  const home = homePath()
  const dependency = await preflightReinstall(root, home)
  if (!readDesktopIdentity(root).ok) throw new Error('the maintenance target is not a verified DSH Desktop installation')
  if (process.platform === 'win32' && !existsSync(quitPath)) throw new Error('the packaged Desktop quit helper is missing')
  const processes = await desktopProcesses(root)
  const mains = processes.filter(p => !/(?:^|\s)--type(?:=|\s)/i.test(p.command))
  if (mains.length !== 1) throw new Error('automatic maintenance requires one running DSH Desktop window')
  return await armAutomaticMaintenance(action, options, {
    home,
    prepare: async base => {
      const prepared = await prepareBridgeMaintenance('install', root, { directory: base })
      const original = JSON.parse(await readFile(prepared.planPath, 'utf8')) as { nodePath: string; electronNode: boolean }
      return { directory: prepared.directory, nodePath: original.nodePath, electronNode: original.electronNode }
    },
    plan: { dependency, root: resolve(root), target: mains[0] as DesktopProcess, nestedResidue: await inspectProfileResidue(home) },
  })
}

/** Arm the same independent lifecycle for the running Tauri host, targeting its electron-rs runtime. */
export async function startTauriAutomaticMaintenance(action: 'reinstall' | 'uninstall', target: { readonly runtime: string; readonly root?: string }, options: AutomaticMaintenanceOptions = {}): Promise<AutomaticMaintenanceJob> {
  validateAutomaticMaintenanceRequest(action, options)
  if (target.root === undefined) throw new Error('automatic maintenance requires a DSH Tauri installation root')
  const layout = tauriLayout({ ...target, root: target.root })
  if (!samePath(process.execPath, layout.executable)) throw new Error('automatic maintenance requires the DSH Tauri runtime hosting this process')
  if (!existsSync(layout.executable) || !existsSync(layout.launcher)) throw new Error('the running DSH Tauri installation is incomplete')
  if (process.platform === 'win32' && !existsSync(tauriQuitPath)) throw new Error('the packaged Tauri quit helper is missing')
  const dependency = preflightTauriMaintenance(layout.runtime)
  const processes = await tauriHostProcesses(layout)
  const mains = processes.filter(p => isTauriRuntimeMain(p, layout))
  if (mains.length !== 1) throw new Error('automatic maintenance requires one running DSH Tauri window')
  return await armAutomaticMaintenance(action, options, {
    home: homePath(),
    prepare: async base => ({ directory: await mkdtemp(join(base, 'install-')), nodePath: process.execPath, electronNode: true }),
    plan: { dependency, root: layout.root, target: mains[0] as DesktopProcess, surface: 'tauri-host', runtime: layout.runtime, launcher: layout.launcher },
  })
}

/**
 * Ask the verified macOS Desktop to quit through its own Quit command (Apple event), exactly as
 * Cmd-Q does: any running-task confirmation stays with the user. The pid and start time are
 * re-read first, so a reused pid or a second copy of the app is never asked.
 */
async function requestPosixQuit(plan: AutomaticPlan): Promise<void> {
  const rows = await processesForMaintenancePlan(plan)
  const current = rows.filter(p => plan.surface === 'tauri-host'
    ? isTauriRuntimeMain(p, { executable: plan.target.path, runtime: plan.runtime as string })
    : samePath(p.path, plan.target.path) && !/(?:^|\s)--type(?:=|\s)/i.test(p.command))
  if (current.length !== 1 || current[0]?.pid !== plan.target.pid || current[0].started !== plan.target.started) {
    throw new Error('the running host is not the one maintenance was requested from; no quit was sent')
  }
  const result = await execute('osascript', ['-e', 'on run argv', '-e', 'tell application (item 1 of argv) to quit', '-e', 'end run', plan.root], 25_000)
  if (result.code !== 0) throw new Error(result.output || 'the host Quit command was not accepted')
}

async function runWorker(path: string): Promise<void> {
  requireLiveDesktop()
  const plan = validatePlan(JSON.parse(await readFile(path, 'utf8')), path)
  let extension: InstalledExtension | undefined
  const checkCancelled = (): void => {
    if (existsSync(join(plan.directory, 'cancel.json'))) throw new Error('bridge maintenance was cancelled before Desktop exited')
  }
  process.env.DSH_HOME = plan.home
  // On Windows the worker's identity is its pipe, not its PID: the pipe dies with it, however it
  // ends, and can never be inherited by a reused PID the way a bare process.kill check can.
  let workerPipe: string | undefined
  const livenessServer: Server = createServer(socket => socket.destroy())
  if (process.platform === 'win32') {
    livenessServer.unref()
    await new Promise<void>(resolve => {
      livenessServer.once('error', () => resolve())
      livenessServer.listen(maintenanceWorkerPipeName(plan.home, plan.id), () => resolve())
    })
    if (livenessServer.listening) workerPipe = maintenanceWorkerPipeName(plan.home, plan.id)
  }
  const publish = async (state: MaintenanceState): Promise<void> => {
    // If the host gave up on this job (readiness timeout), its terminal state wins. Without this
    // a late worker flips "failed" back to "armed" and the settings page oscillates.
    const prior = readAutomaticMaintenance(plan.home)
    if (prior?.id === plan.id && terminal.has(prior.phase)) return
    await atomicJson(join(plan.directory, 'state.json'), { ...state, id: plan.id, workerPid: process.pid,
      ...(workerPipe === undefined ? {} : { workerPipe }), startedAt: plan.createdAt })
  }
  try {
    checkCancelled()
    await runMaintenanceLifecycle(plan.action, {
      publish,
      requestQuit: async () => {
        // Arming proves the worker is independent and loaded. It grants no permission to quit
        // until the original request's response has finished and its host commits this exact job.
        const deadline = Date.now() + 20_000
        let committed = false
        while (Date.now() < deadline) {
          checkCancelled()
          try {
            const record = JSON.parse(await readFile(join(plan.directory, 'commit.json'), 'utf8')) as { id?: unknown; workerPid?: unknown; at?: unknown }
            if (record.id !== plan.id || record.workerPid !== process.pid || typeof record.at !== 'string' || !Number.isFinite(Date.parse(record.at))) {
              throw new Error('invalid bridge maintenance commit')
            }
            committed = true
            break
          } catch (error) {
            // An empty or half-written commit.json is a transient state, not a cancellation.
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
          }
          await delay(100)
        }
        if (!committed) throw new Error('the maintenance request was not committed; Desktop remains open')
        checkCancelled()
        await publish({ phase: 'closing', action: plan.action, at: new Date().toISOString() })
        if (process.platform !== 'win32') {
          await requestPosixQuit(plan)
          return
        }
        await startMaintenanceProgressNotification({ jobId: plan.id, directory: plan.directory, locale: plan.locale ?? 'zh' })
        const result = await execute(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', plan.surface === 'tauri-host' ? tauriQuitPath : quitPath,
          '-TargetPid', String(plan.target.pid), '-ExpectedExecutable', plan.target.path,
          '-ExpectedStartTimeUtc', plan.target.started, '-TimeoutSeconds', '20'], 25_000)
        checkCancelled()
        if (result.code !== 0) throw new Error(result.output || 'the official Desktop Quit menu was not available')
      },
      waitUntilClosed: async () => {
        await waitForDesktopExitOrTerminate({
          inspect: async () => await processesForMaintenancePlan(plan, true),
          checkCancelled,
          terminate: async processes => await terminateDesktopProcesses(processes),
        })
      },
      maintain: async () => {
        checkCancelled()
        if ((await processesForMaintenancePlan(plan, true)).length > 0) throw new Error('the maintenance host was reopened during maintenance; refusing to modify its files')
        if (plan.surface === 'tauri-host') {
          if (preflightTauriMaintenance(plan.runtime as string) !== plan.dependency) throw new Error('REINSTALL_DEPENDENCY_CHANGED')
          return maintainTauriHostPatch(plan.action === 'uninstall' ? 'uninstall' : 'install', plan.runtime as string)
        }
        if (await preflightReinstall(plan.root, plan.home) !== plan.dependency) throw new Error('REINSTALL_DEPENDENCY_CHANGED')
        const bridge = async (action: 'install' | 'uninstall'): Promise<BridgeActionResult> => await runBridgeAction(action, plan.root, {
          node: () => plan.nodePath, installer: defaultInstallerPath, trackResult: true,
          run: async (cmd, args, extra) => await execute(cmd, [...plan.electronNode ? ['--expose-internals'] : [], ...args], 180_000,
            { ...process.env, ...extra, ELECTRON_RUN_AS_NODE: plan.electronNode ? '1' : undefined, ELECTRON_NO_ASAR: '1' }),
        })
        const profile = async (action: 'install' | 'uninstall'): Promise<BridgeActionResult> => await repairProfileExtension(action, plan.root, plan.home,
          runProfileCommand, plan.dependency)
        return await withProfileCheckpoint(plan.home, plan.directory, async () => {
          const residue = await cleanProfileResidue(plan.home)
          const result = await runReinstallTransaction({
            // The action rides on the plan; the worker only executes what it was committed to.
            remove: () => profile('uninstall'),
            absent: () => profileDependencyAbsent(plan.home),
            revert: () => bridge('uninstall'),
            hostAbsent: () => inspectReinstallHost(plan.root).status === 'absent',
            apply: () => bridge('install'), add: () => profile('install'),
          }, plan.action)
          extension = await installedProfileExtension(plan.home)
          return { ...result, output: [residue, result.output].filter(Boolean).join('\n') }
        }, { reconcile: () => reconcileProfile(plan.root, plan.home) })
      },
      restart: async () => {
        if ((await processesForMaintenancePlan(plan, true)).length > 0) throw new Error('the maintenance host is already running; not opening a second instance')
        if (plan.surface === 'tauri-host') {
          const environment: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: plan.home }
          for (const key of Object.keys(environment)) {
            const upper = key.toUpperCase()
            if (upper === 'ELECTRON_RUN_AS_NODE' || upper === 'ELECTRON_NO_ASAR' || upper.startsWith('DSH_BRIDGE_')) delete environment[key]
          }
          await new Promise<void>((resolve, reject) => {
            // windowsHide also suppresses an Electron GUI's initial window on Windows.
            const child = spawn(plan.launcher as string, [], { cwd: plan.root, env: environment, stdio: 'ignore', detached: true })
            child.once('error', reject)
            child.once('spawn', () => { child.unref(); resolve() })
          })
          return await waitForRestartedTauriRuntime(plan)
        }
        const identity = readDesktopIdentity(plan.root)
        if (!identity.ok) throw new Error(`Desktop cannot be safely reopened: ${identity.reason}`)
        const environment: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: plan.home }
        for (const key of Object.keys(environment)) {
          const upper = key.toUpperCase()
          if (upper === 'ELECTRON_RUN_AS_NODE' || upper === 'ELECTRON_NO_ASAR' || upper.startsWith('DSH_BRIDGE_')) {
            delete environment[key]
          }
        }
        return await new Promise<number>((resolve, reject) => {
          const child = spawn(desktopPaths(plan.root).executable, [], { cwd: plan.root, env: environment, stdio: 'ignore', detached: true })
          child.once('error', reject)
          child.once('spawn', () => { child.unref(); resolve(child.pid as number) })
        })
      },
      verify: async (pid, action) => {
        if (action === 'reinstall') {
          if (plan.surface === 'tauri-host') {
            if (hostPatchStatus(plan.runtime as string).status !== 'applied') throw new Error('REINSTALL_HOST_VERIFY_FAILED')
            await waitForRestartedBridge(pid, { timeoutMs: 45_000, endpointPath: join(plan.home, 'dsh-builtin-browser-bridge.json') })
            return
          }
          if (inspectReinstallHost(plan.root).status !== 'applied') throw new Error('REINSTALL_HOST_VERIFY_FAILED')
          await waitForRestartedBridge(pid, { timeoutMs: 45_000, endpointPath: join(plan.home, 'dsh-builtin-browser-bridge.json'),
            ...(extension === undefined ? {} : { extension, home: plan.home }) })
          return
        }
        await delay(1_500)
        if (!(await processesForMaintenancePlan(plan)).some(p => p.pid === pid)) throw new Error('the reopened host did not remain running')
      },
    })
  } catch (error) {
    await publish({ phase: 'cancelled', action: plan.action, at: new Date().toISOString(), ok: false, restarted: false, error: String(error) })
      .catch(writeError => reportMaintenanceFailure('cannot publish the cancelled maintenance state', writeError))
  } finally { await releaseLock(plan) }
}

// Importing this module only exposes functions. Execution requires the private staged plan.
if (process.argv[2] === '--automatic-maintenance' && process.argv[1] !== undefined && resolve(process.argv[1]) === workerPath) {
  void runWorker(resolve(process.argv[3] ?? '')).catch(error => { console.error(String(error)); process.exitCode = 1 })
}
