import { BROWSER_PROFILE_DIR } from '../../assets/browser-policy.mjs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { dshHome } from '../host/paths.ts'
import { fileURLToPath } from 'node:url'

/**
 * Locate a SPAWNABLE Electron binary — one that runs a script given as an
 * argument, i.e. a BARE electron, never a packaged app executable:
 *   0. ELECTRON_PATH (explicit override — user intent beats auto-discovery),
 *   1. the plugin-managed runtime directory (`$DSH_HOME/dsh-builtin-browser-host/electron-runtime`),
 *      isolated from DSH profile node_modules so upgrades never wipe it,
 *   2. the plugin's own electron package (or a prior install's node_modules / pnpm store),
 *      found by a pure filesystem walk — never require(), whose semantics
 *      differ inside an Electron main process (there it is the built-in API
 *      module, not the npm package) and which would trigger electron 44+'s
 *      lazy binary download;
 *   3. every DSH install anchor (electron installed separately, e.g.
 *      `dsh plugin add electron` into the profile or a global prefix),
 *      choosing the NEWEST version found. Older Electron releases (e.g.
 *      33.x) have a compositor defect that intermittently breaks page
 *      capture, so prefer the newest binary available in the environment,
 *   4. the current process, when it IS a bare Electron (dev hosts, e.g.
 *      `electron .`): reuse the host binary. Packaged app executables
 *      (resources/app.asar beside the exe) are never reused — they ignore
 *      the script argument and launch the app itself, typically exiting
 *      immediately via the single-instance lock, which is exactly the
 *      "browser host exited (code=0)" failure on DSH Desktop;
 *   5. last resort: the process ancestry, for hosts that run this plugin in a
 *      child Node process of their own bare-Electron main process.
 * @returns the path to the Electron executable.
 */
/** The discovery inputs {@link resolveElectronPathImpl} selects over, injectable for tests. */
interface ElectronPathInputs {
  /** ELECTRON_PATH (may be unset, empty, or pointing at a missing file). */
  readonly override: string | undefined
  /** True when running inside an Electron main process. */
  readonly inElectron: boolean
  /** process.execPath (candidate for in-process host reuse). */
  readonly execPath: string
  /** The plugin-managed runtime probe (`$DSH_HOME/dsh-builtin-browser-host/electron-runtime`). */
  readonly managed?: () => string | undefined
  /** The plugin's own electron package probe (bundled). */
  readonly bundled: () => string | undefined
  /** The DSH install-anchor probe. */
  readonly anchored: () => string | undefined
  /** The process-ancestry probe (last resort). */
  readonly ancestry: () => string | undefined
}

/**
 * Plugin-owned runtime root (`$DSH_HOME/dsh-builtin-browser-host/electron-runtime`).
 * Lives outside DSH profile `node_modules` so plugin upgrades do not delete it
 * as unreferenced residue and pnpm never blocks its postinstall.
 */
export function managedElectronDir(home: string = dshHome()): string {
  return join(home, BROWSER_PROFILE_DIR, 'electron-runtime')
}

function managedElectronBinary(): string | undefined {
  const pkgRoot = join(managedElectronDir(), 'node_modules', 'electron')
  const executable = electronDistExe(pkgRoot)
  if (executable === undefined) return undefined
  // Match the upstream installer's own completeness test. A crashed extraction can leave
  // dist/electron present before path.txt and dist/version are written; accepting that file as
  // the managed runtime would make every later provisioning pass believe setup was already done.
  const platformPath = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron'
  try {
    if (readFileSync(join(pkgRoot, 'path.txt'), 'utf8') !== platformPath) return undefined
    if (readFileSync(join(pkgRoot, 'dist', 'version'), 'utf8').replace(/^v/, '') !== pkgVersion(pkgRoot)) return undefined
  } catch {
    return undefined
  }
  return executable
}

export function resolveElectronPath(): string {
  return resolveElectronPathImpl({
    override: process.env.ELECTRON_PATH,
    inElectron: typeof process.versions.electron === 'string',
    execPath: process.execPath,
    managed: managedElectronBinary,
    bundled: bundledElectronBinary,
    anchored: anchoredElectronBinary,
    ancestry: hostElectronViaProcessTree,
  })
}

/**
 * Pure selection over the discovery probes, in order:
 *   0. override (user intent) → 1. managed runtime → 2. bundled package → 3. anchors (newest) →
 *   4. in-process BARE host → 5. process ancestry → throw.
 * Packaged app executables are never reused (steps 4/5 skip them).
 */
function resolveElectronPathImpl(inputs: ElectronPathInputs): string {
  // 0. Explicit override first: a user-set ELECTRON_PATH is a deliberate
  //    choice and must beat every auto-discovery (including the bundled
  //    package) — auto-discovery is a fallback, not an override.
  const override = inputs.override
  if (typeof override === 'string' && override.length > 0 && existsSync(override)) return override
  // 1. Plugin-managed standalone runtime (on-demand download target).
  const managed = inputs.managed?.()
  if (managed !== undefined) return managed
  // 2. The plugin's own electron package (filesystem probe). Never require():
  //    inside an Electron main process require('electron') is the built-in
  //    API module, not the npm package, and electron 44+ downloads its binary
  //    on first require — probing must stay side-effect free (available()
  //    would otherwise block DSH startup on the download).
  const bundled = inputs.bundled()
  if (bundled !== undefined) return bundled
  // 3. DSH install anchors, newest wins. (The plugin's own tree — plain and
  //    pnpm store layouts — was already scanned in step 2; the anchors cover
  //    electron installed separately, e.g. `dsh plugin add electron` into the
  //    profile or a global prefix.)
  const anchored = inputs.anchored()
  if (anchored !== undefined) return anchored
  // 4. The current process IS a bare Electron (dev hosts, e.g. `electron .`):
  //    reuse the host binary — it cannot be missing because we are running on
  //    it. A PACKAGED app executable (resources/app.asar beside it, e.g. DSH
  //    Desktop.exe) is NOT spawnable as bare electron: it ignores the script
  //    argument, launches the app itself, and typically exits immediately
  //    (single-instance lock) — so it is never reused.
  if (inputs.inElectron) {
    const exe = inputs.execPath
    if (typeof exe === 'string' && exe.length > 0 && existsSync(exe) && isBareElectron(exe)) return exe
  }
  // 5. Last resort for child Node processes of bare-Electron hosts. When this process already
  //    is Electron, step 4 has given the only relevant answer: walking ancestors can rediscover
  //    the same packaged executable but never make it spawnable, and on Windows each hop is a
  //    PowerShell CIM query.
  if (!inputs.inElectron) {
    const hostExe = inputs.ancestry()
    if (hostExe !== undefined) return hostExe
  }
  throw new Error(
    'dsh-builtin-browser: cannot locate a spawnable Electron binary. ' +
    'The standalone Electron channel prepares that binary automatically when selected; right after ' +
    'selection this can mean the one-time download is still running. Settings → Browser → Readiness ' +
    'shows that state and can retry it. To prepare it by hand instead, run `npx --no ' +
    'dsh-browser-install-electron`, or set ELECTRON_PATH to an existing electron executable. Note: a ' +
    'packaged Electron app executable (e.g. DSH Desktop.exe) cannot be reused — only a bare electron ' +
    'binary can be spawned.',
  )
}

/** DSH install anchors: electron installed separately (profile / global prefix), newest wins. */
function anchoredElectronBinary(): string | undefined {
  const require = createRequire(import.meta.url)
  const candidates: Array<{ version: string; path: string }> = []
  const add = (version: string, path: string | undefined): void => {
    if (path !== undefined) candidates.push({ version, path })
  }
  const anchors: string[] = []
  const globalPrefix = process.env.npm_config_prefix ?? process.env.PREFIX
  if (globalPrefix !== undefined) {
    anchors.push(join(globalPrefix, 'node_modules'))
    anchors.push(join(globalPrefix, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'))
  }
  if (process.env.DSH_HOME !== undefined) {
    anchors.push(join(process.env.DSH_HOME, 'profiles', 'node_modules'))
  }
  for (const anchor of anchors) {
    try {
      const resolved: unknown = require.resolve('electron', { paths: [anchor] })
      // Inside an Electron main process resolve('electron') yields the
      // built-in module NAME (not a path) — requiring an absolute path keeps
      // electronExeBeside from probing cwd-relative garbage like ./dist/.
      if (typeof resolved === 'string' && resolved.length > 0 && isAbsolute(resolved)) {
        add(versionOf(resolved), electronExeBeside(resolved))
      }
    } catch {
      // continue probing
    }
  }
  return pickNewest(candidates)
}

/**
 * The plugin's own electron package binary, found by a pure filesystem walk
 * (never require(), whose semantics differ inside an Electron main process —
 * there `require('electron')` is the built-in API module, not the npm package
 * — and which would trigger electron 44+'s lazy binary download when the dist
 * is missing). Checks every `node_modules/electron` above this module,
 * including pnpm virtual-store layouts, and returns the NEWEST ready binary.
 * Scan ONLY the plugin's own install tree: never cwd or the executable's
 * directory, which can sit inside an unrelated project whose node_modules may
 * hold a different electron (executing the newest random binary in the
 * filesystem is a supply-chain hazard with no benefit).
 */
function bundledElectronBinary(): string | undefined {
  const candidates: Array<{ version: string; path: string }> = []
  const consider = (pkgRoot: string, versionHint: string): void => {
    const exe = electronDistExe(pkgRoot)
    if (exe !== undefined) candidates.push({ version: versionHint || pkgVersion(pkgRoot), path: exe })
  }
  let dir = fileURLToPath(new URL('.', import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    // Plain (npm/yarn, hoisted) layout: <ancestor>/node_modules/electron.
    const plain = join(dir, 'node_modules', 'electron')
    if (existsSync(join(plain, 'package.json'))) consider(plain, '')
    // pnpm layout: <ancestor>/node_modules/.pnpm or <ancestor>/.pnpm, with
    // electron@<version>/node_modules/electron entries.
    for (const storeRoot of [join(dir, 'node_modules', '.pnpm'), join(dir, '.pnpm')]) {
      if (!existsSync(storeRoot)) continue
      for (const entry of readdirSync(storeRoot)) {
        if (!entry.startsWith('electron@')) continue
        const pkg = join(storeRoot, entry, 'node_modules', 'electron')
        // Strip pnpm's peer-dependency suffix (electron@44.0.0_@types+node@22).
        if (existsSync(join(pkg, 'package.json'))) consider(pkg, entry.slice('electron@'.length).split('_')[0])
      }
    }
    const parent = join(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return pickNewest(candidates)
}

/** The electron version from a package root's package.json, or '0.0.0'. */
function pkgVersion(pkgRoot: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** The highest-versioned candidate's path, or undefined when none. */
function pickNewest(candidates: Array<{ version: string; path: string }>): string | undefined {
  let best: { version: string; path: string } | undefined
  for (const c of candidates) {
    if (best === undefined || compareVersions(c.version, best.version) > 0) best = c
  }
  return best?.path
}

/** One process lookup abstraction: the default reads /proc on POSIX and the cached CIM snapshot on Windows. */
interface ProcessAncestryReader {
  readonly executable: (pid: number) => string | undefined
  readonly parent: (pid: number) => number | undefined
}

/** One row of a bulk Win32_Process snapshot. */
interface WindowsCimProcess {
  readonly pid: number
  readonly parentPid: number | undefined
  readonly name: string
  readonly executablePath: string | undefined
  readonly commandLine: string
}

type WindowsCimProcessSnapshot = ReadonlyMap<number, WindowsCimProcess>

/** How long a single bulk CIM snapshot serves plain-Node Windows ancestry walks. */
const WINDOWS_CIM_SNAPSHOT_TTL_MS = 10_000

/** One PowerShell call returns every process row the whole multi-hop walk can read. */
const WINDOWS_CIM_PROCESS_QUERY = "$ErrorActionPreference='Stop'; "
  + '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
  + 'Get-CimInstance Win32_Process -ErrorAction Stop | '
  + 'Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress'

/** Normalize PowerShell ConvertTo-Json's single-object-or-array output into a PID index. */
function parseWindowsCimProcessSnapshot(text: string): WindowsCimProcessSnapshot {
  const json = text.replace(/^\uFEFF/u, '').trim()
  if (json === '') return new Map()
  const parsed: unknown = JSON.parse(json)
  if (parsed === null) return new Map()
  const rows: readonly unknown[] = Array.isArray(parsed) ? parsed : [parsed]
  const snapshot = new Map<number, WindowsCimProcess>()
  for (const row of rows) {
    if (row === null || typeof row !== 'object') throw new Error('invalid Win32_Process snapshot row')
    const record = row as Record<string, unknown>
    const pid = record.ProcessId
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 0) {
      throw new Error('invalid Win32_Process snapshot ProcessId')
    }
    const rawParent = record.ParentProcessId
    const parentPid = typeof rawParent === 'number' && Number.isSafeInteger(rawParent) && rawParent > 1
      ? rawParent
      : undefined
    snapshot.set(pid, {
      pid,
      parentPid,
      name: typeof record.Name === 'string' ? record.Name : '',
      executablePath: typeof record.ExecutablePath === 'string' && record.ExecutablePath.length > 0
        ? record.ExecutablePath
        : undefined,
      commandLine: typeof record.CommandLine === 'string' ? record.CommandLine : '',
    })
  }
  return snapshot
}

/** The one bulk plain-Node Windows query; failures are handled by the snapshot cache. */
function queryWindowsCimProcessSnapshot(): string {
  return execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    WINDOWS_CIM_PROCESS_QUERY,
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  })
}

interface WindowsCimProcessCache {
  readonly snapshot: () => WindowsCimProcessSnapshot
  readonly clear: () => void
}

/**
 * Short-lived cache over one bulk query. A failed or malformed query is cached as an empty
 * snapshot too, so one walk cannot fall back to one PowerShell spawn per PID and per hop.
 * @param options - injectable query/clock/TTL (tests only; production uses the defaults).
 */
function createWindowsCimProcessCache(options: {
  readonly now?: () => number
  readonly ttlMs?: number
  readonly query?: () => string
} = {}): WindowsCimProcessCache {
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? WINDOWS_CIM_SNAPSHOT_TTL_MS
  const query = options.query ?? queryWindowsCimProcessSnapshot
  let cached: { readonly expiresAt: number; readonly snapshot: WindowsCimProcessSnapshot } | undefined
  return {
    snapshot() {
      const at = now()
      if (cached !== undefined && at < cached.expiresAt) return cached.snapshot
      let snapshot: WindowsCimProcessSnapshot = new Map()
      try {
        snapshot = parseWindowsCimProcessSnapshot(query())
      } catch {
        // Missing/blocked PowerShell or bad JSON simply leaves ancestry unknown.
      }
      cached = { expiresAt: now() + ttlMs, snapshot }
      return snapshot
    },
    clear() { cached = undefined },
  }
}

const windowsCimProcessCache = createWindowsCimProcessCache()

/** Read a PID's executable and parent from the same cached snapshot. */
function windowsCimProcessAncestry(cache: WindowsCimProcessCache): ProcessAncestryReader {
  return {
    executable: pid => cache.snapshot().get(pid)?.executablePath,
    parent: pid => cache.snapshot().get(pid)?.parentPid,
  }
}

/**
 * Last-resort Electron discovery: walk this process's ancestry looking for a
 * parent process whose executable is a BARE Electron binary (only bare
 * electron can be spawned with a script argument). Covers hosts that run the
 * plugin in a child Node process of their own Electron main process: the host
 * binary is already on disk and running, so reusing it needs no extra
 * install. Filesystem-only on POSIX (/proc); on Windows the plain-Node path
 * uses one cached bulk PowerShell CIM snapshot for the whole walk — this path
 * only runs when every other lookup failed, so its latency never touches the
 * happy path, and a missing/blocked powershell simply yields nothing.
 */
function hostElectronViaProcessTree(
  reader: ProcessAncestryReader = { executable: processExecutable, parent: processParent },
  startPid: number = process.ppid,
): string | undefined {
  let pid: number | undefined = startPid
  for (let depth = 0; depth < 6 && pid !== undefined && pid > 1; depth++) {
    const exe = reader.executable(pid)
    if (exe !== undefined && isBareElectron(exe)) return exe
    pid = reader.parent(pid)
  }
  return undefined
}

/** The executable path of a running process, or undefined when unknown. */
function processExecutable(pid: number): string | undefined {
  try {
    if (process.platform === 'win32') {
      return windowsCimProcessCache.snapshot().get(pid)?.executablePath
    }
    const exe = readlinkSync(`/proc/${pid}/exe`)
    return exe.length > 0 ? exe : undefined
  } catch {
    return undefined
  }
}

/** The parent pid of a running process, or undefined when unknown. */
function processParent(pid: number): number | undefined {
  try {
    if (process.platform === 'win32') {
      return windowsCimProcessCache.snapshot().get(pid)?.parentPid
    }
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // Format: pid (comm) state ppid ... — comm is parenthesized and may
    // itself contain spaces/parens, so parse from the LAST ')'; ppid is the
    // second field after it.
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)
    const n = Number(fields[1])
    return Number.isInteger(n) && n > 1 ? n : undefined
  } catch {
    return undefined
  }
}

/**
 * True when the given executable is an Electron binary. The name match
 * covers dev binaries (electron, electron.exe); the resources marker covers
 * packaged apps whose exe carries the product name (e.g. "DSH Desktop.exe") —
 * every Electron distribution ships `resources/electron.asar`,
 * `resources/app.asar`, or `resources/default_app.asar` beside the binary.
 */
function isElectronBinary(exe: string): boolean {
  if (basename(exe).toLowerCase().includes('electron')) return true
  const resources = join(dirname(exe), 'resources')
  return existsSync(join(resources, 'electron.asar'))
    || existsSync(join(resources, 'app.asar'))
    || existsSync(join(resources, 'default_app.asar'))
}

/**
 * True when the executable is a BARE (unpackaged) Electron that can be
 * spawned with a script argument (`exe script.js --rpc-port N`). Packaged
 * apps carry their code inside a resources dir (`app.asar`, or an unpacked
 * `app` dir) and are NOT spawnable as bare electron: they ignore the script
 * argument and launch the app itself, typically exiting immediately via the
 * single-instance lock — spawning e.g. DSH Desktop.exe is exactly the
 * "browser host exited (code=0)" failure. A portable single-file build (no
 * resources dir at all) likewise cannot run a script argument.
 */
function isBareElectron(exe: string): boolean {
  const dir = dirname(exe)
  // Windows/Linux keep resources beside the binary; macOS app bundles keep
  // them in Contents/Resources, one level above the binary's MacOS dir.
  const resourcesList = process.platform === 'darwin'
    ? [join(dir, '..', 'Resources'), join(dir, 'resources')]
    : [join(dir, 'resources')]
  for (const resources of resourcesList) {
    if (existsSync(join(resources, 'app.asar')) || existsSync(join(resources, 'app'))) return false
  }
  // A real electron always ships a resources dir somewhere; requiring one
  // keeps every not-actually-spawnable layout out.
  if (!resourcesList.some(p => existsSync(p))) return false
  return isElectronBinary(exe)
}

/** Extract an electron version like "43.4.0" from a path containing it. */
function versionOf(path: string): string {
  const match = /electron@(\d+\.\d+\.\d+)/.exec(path)
  return match?.[1] ?? '0.0.0'
}

/** Compare dotted numeric versions; higher wins. */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(n => Number(n) || 0)
  const pb = b.split('.').map(n => Number(n) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** Candidate executable layouts used by the Electron npm package on one platform. */
function electronDistCandidates(pkgRoot: string, platform: NodeJS.Platform = process.platform): string[] {
  // macOS keeps the runnable binary inside the Electron.app bundle; unlike
  // Windows/Linux there is no dist/electron(.exe) sibling to probe.
  if (platform === 'darwin') {
    return [join(pkgRoot, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')]
  }
  return [
    join(pkgRoot, 'dist', 'electron.exe'),
    join(pkgRoot, 'dist', 'electron'),
  ]
}

/** From an electron package entry file, find the dist executable beside it. */
function electronExeBeside(entry: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const packageRoots = [dirname(entry), join(dirname(entry), '..')]
  for (const packageRoot of packageRoots) {
    const candidate = electronDistExe(packageRoot, platform)
    if (candidate !== undefined) return candidate
  }
  return undefined
}

/** From an electron package root, find its dist executable. */
function electronDistExe(pkgRoot: string, platform: NodeJS.Platform = process.platform): string | undefined {
  for (const candidate of electronDistCandidates(pkgRoot, platform)) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** One RPC round-trip with the child. */

export const electronPathInternals = {
  WINDOWS_CIM_SNAPSHOT_TTL_MS,
  WINDOWS_CIM_PROCESS_QUERY,
  createWindowsCimProcessCache,
  electronDistCandidates,
  electronDistExe,
  electronExeBeside,
  hostElectronViaProcessTree,
  isBareElectron,
  managedElectronBinary,
  parseWindowsCimProcessSnapshot,
  resolveElectronPath,
  resolveElectronPathImpl,
  windowsCimProcessAncestry,
}
