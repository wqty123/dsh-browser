/** Process discovery, shutdown barriers and last-resort cleanup for automatic maintenance. */
import { execFile } from 'node:child_process'
import { basename, isAbsolute } from 'node:path'
import { desktopLayout, desktopPaths } from './desktop-identity.ts'
import { encodePowerShellScript, windowsPowerShellPath } from './windows-system.ts'
import { isDesktopExecutable } from '../../desktop-bridge/desktop-processes.mjs'
import { MAINTENANCE_QUIT_WAIT_MS } from '../../assets/browser-policy.mjs'

export interface DesktopProcess { readonly pid: number; readonly path: string; readonly command: string; readonly started: string }

const delay = async (ms: number): Promise<void> => await new Promise(resolve => setTimeout(resolve, ms))

export async function execute(command: string, args: readonly string[], timeout = 15_000, environment?: NodeJS.ProcessEnv): Promise<{ code: number; output: string; stdout: string }> {
  return await new Promise(resolve => {
    execFile(command, [...args], { windowsHide: true, shell: false, encoding: 'utf8', timeout, maxBuffer: 1_048_576,
      ...(environment === undefined ? {} : { env: environment }) }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, output: `${stdout}\n${stderr}`.trim(), stdout })
    })
  })
}
// The Desktop also ships a Node-mode CLI under its executable; it is not a GUI to close.
const NODE_MODE = /(?:^|\s)--expose-internals(?:\s|$)|\.[cm]?js(?:"|\s|$)|(?:^|\s)(?:--eval|--print|--input-type)(?:=|\s|$)|(?:^|\s)-(?:e|p)(?:\s|$)/i

/** Node-mode maintenance workers use the host executable but are outside the host process tree. */
export const MAINTENANCE_WORKER_COMMAND = /(?:^|\s)--expose-internals(?:\s|$)/i

/** GUI processes on macOS/Linux: `ps` gives pid, start time, executable path and argv. */
async function posixExecutableProcesses(executables: readonly string[], bundleRoot?: string, nodeMode: RegExp | null = NODE_MODE): Promise<DesktopProcess[]> {
  const psEnv: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' }
  const [started, commands] = await Promise.all([
    execute('ps', ['-axww', '-o', 'pid=,lstart=,comm='], 15_000, psEnv),
    execute('ps', ['-axww', '-o', 'pid=,args='], 15_000, psEnv),
  ])
  if (started.code !== 0 || commands.code !== 0) throw new Error('cannot inspect running host processes')
  const argv = new Map<number, string>()
  for (const line of commands.stdout.split('\n')) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line)
    if (match !== null) argv.set(Number(match[1]), match[2] as string)
  }
  const rows: DesktopProcess[] = []
  for (const line of started.stdout.split('\n')) {
    // lstart is always five fields under C locale: "Fri Nov 20 04:10:00 2026".
    const match = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/.exec(line)
    if (match === null) continue
    const path = (match[3] as string).trim()
    if (!isAbsolute(path)) continue
    const matched = executables.some(expected => isDesktopExecutable(path, expected, bundleRoot))
    if (!matched) continue
    const at = Date.parse(match[2] as string)
    if (!Number.isFinite(at)) throw new Error('cannot identify a running host process')
    rows.push({ pid: Number(match[1]), path, command: argv.get(Number(match[1])) ?? '', started: new Date(at).toISOString() })
  }
  return rows.filter(p => nodeMode === null || !nodeMode.test(p.command))
}

async function posixDesktopProcesses(root: string, includeBundleHelpers = false): Promise<DesktopProcess[]> {
  const layout = desktopLayout(root)
  const bundleRoot = includeBundleHelpers && !('error' in layout) && layout.name === 'macos-bundle'
    ? root
    : undefined
  return await posixExecutableProcesses([desktopPaths(root).executable], bundleRoot)
}

function identifyProcesses(value: unknown, matches: (path: string) => boolean, nodeMode: RegExp | null): DesktopProcess[] {
  const rows = Array.isArray(value) ? value : value === null ? [] : [value]
  return rows.filter((row): row is DesktopProcess => {
    if (row === null || typeof row !== 'object') throw new Error('host process inspection was incomplete')
    const p = row as Partial<DesktopProcess>
    if (typeof p.path !== 'string' || p.path === '' || typeof p.command !== 'string' || !Number.isSafeInteger(p.pid) || typeof p.started !== 'string') {
      throw new DesktopProcessIdentityUnavailable('cannot identify a running host process')
    }
    if (!matches(p.path)) return false
    return nodeMode === null || !nodeMode.test(p.command)
  })
}

/** Validate a CIM snapshot without treating an incomplete process identity as an exited process. */
export function identifyDesktopProcesses(root: string, value: unknown): DesktopProcess[] {
  const expected = desktopPaths(root).executable
  return identifyProcesses(value, path => isDesktopExecutable(path, expected, undefined, 'win32'), NODE_MODE)
}

/** Validate a CIM snapshot against the exact executable paths one host may use. */
export function identifyExecutableProcesses(executables: readonly string[], value: unknown, nodeMode: RegExp | null = NODE_MODE): DesktopProcess[] {
  return identifyProcesses(value, path => executables.some(expected => isDesktopExecutable(path, expected, undefined, 'win32')), nodeMode)
}

export async function executableProcesses(executables: readonly string[], nodeMode: RegExp | null = NODE_MODE): Promise<DesktopProcess[]> {
  if (process.platform !== 'win32') return await posixExecutableProcesses(executables, undefined, nodeMode)
  const names = [...new Set(executables.map(path => basename(path)))].map(name => `Name='${name.replaceAll("'", "''")}'`).join(' OR ')
  const script = `$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $rows = @((Get-CimInstance Win32_Process -Filter "${names}" -ErrorAction Stop) | ForEach-Object { @{pid=[int]$_.ProcessId;path=$_.ExecutablePath;command=$_.CommandLine;started=$_.CreationDate.ToUniversalTime().ToString('o')} }); ConvertTo-Json -InputObject $rows -Compress`
  const r = await execute(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellScript(script)])
  if (r.code !== 0) throw new Error('cannot inspect running host processes')
  let value: unknown
  try { value = JSON.parse(r.stdout.replace(/^\uFEFF/, '').trim()) } catch { throw new Error('host process inspection returned invalid data') }
  return identifyExecutableProcesses(executables, value, nodeMode)
}

export async function desktopProcesses(root: string, includeBundleHelpers = false): Promise<DesktopProcess[]> {
  if (process.platform !== 'win32') return await posixDesktopProcesses(root, includeBundleHelpers)
  return await executableProcesses([desktopPaths(root).executable])
}

class DesktopProcessIdentityUnavailable extends Error {}

/** Wait through incomplete shutdown snapshots, but require a complete empty snapshot before writing. */
export async function waitForDesktopExit(deps: {
  readonly inspect: () => Promise<readonly DesktopProcess[]>
  readonly checkCancelled: () => void
  readonly pause?: () => Promise<void>
  readonly now?: () => number
  readonly waitMs?: number
}): Promise<void> {
  const now = deps.now ?? Date.now
  const deadline = now() + (deps.waitMs ?? MAINTENANCE_QUIT_WAIT_MS)
  let incomplete = false
  while (now() < deadline) {
    deps.checkCancelled()
    try {
      const rows = await deps.inspect()
      deps.checkCancelled()
      if (rows.length === 0) return
      incomplete = false
    } catch (error) {
      if (!(error instanceof DesktopProcessIdentityUnavailable)) throw error
      incomplete = true
    }
    await (deps.pause ?? (() => delay(1_000)))()
  }
  throw new Error(incomplete
    ? 'cannot verify that DSH Desktop exited: process identity remains unavailable; maintenance was cancelled'
    : 'Desktop did not exit; maintenance was cancelled. Any running-task confirmation remains under your control.')
}
const MAINTENANCE_FORCE_QUIT_WAIT_MS = 15_000

/** Count leftover Desktop processes that still own a window. Windows only. */
async function desktopWindowedProcesses(processes: readonly DesktopProcess[]): Promise<number> {
  const ids = processes.map(p => p.pid).join(',')
  const script = `$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='SilentlyContinue'; $leftover = @(Get-Process -Id @(${ids}) -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }); ConvertTo-Json -Compress -InputObject @{count=$leftover.Count}`
  const r = await execute(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellScript(script)], 15_000)
  if (r.code !== 0) throw new Error('cannot check whether leftover Desktop processes have a window')
  const parsed = JSON.parse(r.stdout.replace(/^\uFEFF/, '').trim()) as { count?: unknown }
  return typeof parsed?.count === 'number' ? parsed.count : 0
}

/**
 * Terminate the Desktop processes a graceful quit could not stop — but only a windowless
 * one. A Desktop that stayed open WITH a window may be waiting on a user confirmation
 * (a declined running-task prompt); killing it would bypass that consent. A windowless
 * leftover cannot be waiting on a click: it is the wedged kind this fallback exists for.
 */
export async function terminateDesktopProcesses(processes: readonly DesktopProcess[]): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error('Desktop did not exit; any running-task confirmation remains under your control.')
  }
  if (await desktopWindowedProcesses(processes) > 0) {
    throw new Error('Desktop did not exit; a remaining window or confirmation stays under your control.')
  }
  const executables = [...new Set(processes.map(p => p.path))]
  const currentRows = await executableProcesses(executables, null)
  for (const p of processes) {
    const current = currentRows.find(row => row.pid === p.pid && row.started === p.started && isDesktopExecutable(row.path, p.path, undefined, 'win32'))
    if (current === undefined) continue
    // Exit races are expected: the process may be gone by the time taskkill runs.
    await execute('taskkill', ['/F', '/PID', String(p.pid)], 15_000).catch(() => {})
  }
}

/**
 * Wait for Desktop to exit gracefully, and if the deadline passes with processes still
 * alive, terminate them and wait once more. A wedged quit — a will-quit handler that
 * re-quits after every window is gone (rev4) leaves the main process windowless and
 * alive forever — is a permanent dead end without this escape: the upgrade that would
 * fix the wedge can never start because its own quit never finishes.
 */
export async function waitForDesktopExitOrTerminate(deps: {
  readonly inspect: () => Promise<readonly DesktopProcess[]>
  readonly checkCancelled: () => void
  readonly terminate: (processes: readonly DesktopProcess[]) => Promise<void>
  readonly pause?: () => Promise<void>
  readonly now?: () => number
  readonly waitMs?: number
  readonly forceWaitMs?: number
}): Promise<void> {
  try {
    await waitForDesktopExit(deps)
    return
  } catch (error) {
    // A user cancellation always wins over the fallback.
    deps.checkCancelled()
    let leftover: readonly DesktopProcess[]
    try {
      leftover = await deps.inspect()
    } catch {
      // Identity was already unreliable during the graceful wait; keep that error.
      throw error
    }
    if (leftover.length === 0) return
    await deps.terminate(leftover)
    await waitForDesktopExit({ ...deps, waitMs: deps.forceWaitMs ?? MAINTENANCE_FORCE_QUIT_WAIT_MS })
  }
}

