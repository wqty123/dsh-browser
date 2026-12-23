import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { closeStaleMaintenanceProgressWindows, commitAutomaticMaintenance, identifyDesktopProcesses, identifyExecutableProcesses, isTauriHostProcess, maintenanceProgressLaunchOptions, readAutomaticMaintenance, startAutomaticMaintenance, startMaintenanceProgressNotification, waitForDesktopExit, waitForDesktopExitOrTerminate } from '../lib/browser-electron/automatic-maintenance.js'
import { MAINTENANCE_WORKER_COMMAND } from '../lib/browser-electron/maintenance-processes.js'
import { runMaintenanceLifecycle } from '../lib/browser-electron/maintenance-lifecycle.js'
import { tauriLauncherExecutable, tauriRuntimeExecutable } from '../lib/browser-electron/tauri-host.js'

const processRoot = join(tmpdir(), 'desktop-process-fixture')
const desktopProcess = { pid: 54600, path: join(processRoot, 'DeepSeek Harness.exe'), command: '"DeepSeek Harness.exe" --remote-debugging-port=9333', started: '2026-11-20T09:36:37.9057920Z' }

function exitWait(snapshots) {
  let clock = 0
  let reads = 0
  const deps = {
    inspect: async () => identifyDesktopProcesses(processRoot, snapshots[Math.min(reads++, snapshots.length - 1)]),
    checkCancelled: () => {},
    now: () => clock,
    pause: async () => { clock += 1_000 },
  }
  return { deps, reads: () => reads }
}

test('Desktop discovery accepts a debugging argument without requiring Explorer ancestry', () => {
  assert.deepEqual(identifyDesktopProcesses(processRoot, [desktopProcess]), [desktopProcess])
  assert.deepEqual(identifyDesktopProcesses(processRoot, [{ ...desktopProcess, command: '"DeepSeek Harness.exe" --expose-internals worker.js' }]), [])
})

test('Tauri process identity selects only its runtime executable and never a Desktop process', () => {
  const runtimeExecutable = join(processRoot, 'tauri', 'runtime', 'win32-x64', 'DSH Tauri.exe')
  const launcherExecutable = join(processRoot, 'tauri', 'deepseek-harness-desktop.exe')
  const runtimeMain = { pid: 6100, path: runtimeExecutable, command: `"${runtimeExecutable}" "${join(dirname(runtimeExecutable), 'main.cjs')}" --port 49152 --tauri-identifier dsh-tauri`, started: '2026-12-14T09:36:37.9057920Z' }
  const rows = [
    runtimeMain,
    { ...runtimeMain, pid: 6101, command: `"${runtimeExecutable}" --type=renderer --tauri-identifier dsh-tauri` },
    { ...runtimeMain, pid: 6102, command: `"${runtimeExecutable}" --input-type=module --eval=import('data:text/javascript;base64,xx') --profile desktop` },
    { ...runtimeMain, pid: 6103, command: `"${runtimeExecutable}" --expose-internals worker.js --automatic-maintenance plan.json` },
    { ...runtimeMain, pid: 6104, command: `"${runtimeExecutable}" cli.js --profile web` },
    { pid: 6200, path: launcherExecutable, command: `"${launcherExecutable}"`, started: runtimeMain.started },
    { pid: 6300, path: join(processRoot, 'desktop', 'DeepSeek Harness.exe'), command: '"DeepSeek Harness.exe"', started: runtimeMain.started },
  ]
  const discovered = identifyExecutableProcesses([runtimeExecutable, launcherExecutable], rows, MAINTENANCE_WORKER_COMMAND)
  assert.deepEqual(discovered.map(row => row.pid), [6100, 6101, 6102, 6104, 6200])
  assert.deepEqual(identifyExecutableProcesses([runtimeExecutable, launcherExecutable], rows, null).map(row => row.pid), [6100, 6101, 6102, 6103, 6104, 6200], 'cleanup re-identification includes Node-mode host processes')
  assert.deepEqual(discovered.filter(row => isTauriHostProcess(row, {
    executable: runtimeExecutable, launcher: launcherExecutable, runtime: dirname(runtimeExecutable),
  })).map(row => row.pid), [6100, 6101, 6102, 6200])
})

test('the Tauri quit helper verifies the exact process and stays inside File > Quit', () => {
  const script = readFileSync(new URL('../desktop-bridge/request-tauri-quit.ps1', import.meta.url), 'utf8')
  for (const required of ['PROCESS_IDENTITY_MISMATCH', 'PID_REUSED', 'AMBIGUOUS_QUIT_MENU', 'QUIT_MENU_TIMEOUT', 'uia-html-menu']) assert.ok(script.includes(required), required)
  for (const label of ['\\u6587\\u4ef6', '\\u9000\\u51fa', 'File', 'Quit']) assert.ok(script.includes(label), label)
  assert.match(script, /ControlType\]::Button/)
  assert.match(script, /ControlType\]::MenuItem/)
  assert.match(script, /ControlType\]::Hyperlink/)
  assert.match(script, /ControlType\]::Custom/)
  assert.match(script, /ConvertTo-MenuLabel/)
  assert.match(script, /Ctrl\|Control\|Alt\|Shift/)
  assert.match(script, /TreeScope\]::Children, \[Windows\.Automation\.Condition\]::TrueCondition/)
  assert.match(script, /Read-TrustedProcessIds/)
  assert.match(script, /ParentProcessId/)
  assert.match(script, /Request-AccessibilityTree/)
  assert.match(script, /SendMessageTimeout/)
  assert.match(script, /0x003D/)
  assert.match(script, /Invoke-MouseClick/)
  assert.match(script, /mouse_event/)
  assert.match(script, /\$down -ge 0 -and \$down -le 600/)
  assert.match(script, /BoundingRectangle/)
  assert.doesNotMatch(script, /LegacyIAccessiblePattern/)
  assert.doesNotMatch(script, /taskkill|Stop-Process/)
})

test('the Windows GUI restart is not spawned with windowsHide', () => {
  // Node's windowsHide suppresses an Electron GUI's initial window too, not only a console.
  // The maintenance worker stays hidden through its broker; the user-facing relaunch must be normal.
  const source = readFileSync(new URL('../src/browser-electron/automatic-maintenance.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /windowsHide:\s*true/)
  assert.match(source, /spawn\(plan\.launcher as string, \[\], \{ cwd: plan\.root, env: environment, stdio: 'ignore', detached: true \}\)/)
  assert.match(source, /spawn\(desktopPaths\(plan\.root\)\.executable, \[\], \{ cwd: plan\.root, env: environment, stdio: 'ignore', detached: true \}\)/)
})

test('a complete empty process snapshot permits maintenance without waiting', async () => {
  const f = exitWait([[]])
  await waitForDesktopExit(f.deps)
  assert.equal(f.reads(), 1)
})

test('quit tolerates disappearing process identities but does not install until a complete empty snapshot', async () => {
  for (const field of ['path', 'command', 'started']) {
    const f = exitWait([[{ ...desktopProcess, [field]: null }], [desktopProcess], []])
    const calls = []
    const result = await runMaintenanceLifecycle('install', {
      requestQuit: async () => { calls.push('quit') },
      waitUntilClosed: async () => await waitForDesktopExit(f.deps),
      maintain: async () => {
        assert.equal(f.reads(), 3)
        calls.push('install')
        return { ok: true, code: 0, output: 'installed', command: 'fixture' }
      },
      restart: async () => { calls.push('restart'); return 12345 },
      verify: async () => { calls.push('verify') },
      publish: async () => {},
    })
    assert.equal(result.phase, 'completed')
    assert.deepEqual(calls, ['quit', 'install', 'restart', 'verify'])
  }
})

test('persistent identity loss or a live Desktop times out without authorizing writes', async () => {
  for (const row of [{ ...desktopProcess, path: null }, desktopProcess]) {
    const f = exitWait([[row]])
    let modified = false
    const result = await runMaintenanceLifecycle('install', {
      requestQuit: async () => {},
      waitUntilClosed: async () => await waitForDesktopExit(f.deps),
      maintain: async () => { modified = true; throw new Error('unexpected install') },
      restart: async () => { modified = true; return 12345 },
      verify: async () => {},
      publish: async () => {},
    })
    assert.equal(result.phase, 'cancelled')
    assert.match(result.error, row.path === null ? /identity remains unavailable/ : /Desktop did not exit/)
    assert.equal(f.reads(), 60)
    assert.equal(modified, false)
  }
})

test('a wedged quit is force-terminated after the graceful deadline so the upgrade can proceed', async () => {
  // rev4's will-quit handler re-quits with no windows left: the process stays alive
  // forever, so the upgrade that would fix it can never start. The worker terminates
  // the leftover processes once the graceful wait is exhausted.
  let wedged = true
  const terminated = []
  let clock = 0
  const deps = {
    inspect: async () => wedged ? [desktopProcess] : [],
    checkCancelled: () => {},
    terminate: async processes => { terminated.push(...processes.map(p => p.pid)); wedged = false },
    now: () => clock,
    pause: async () => { clock += 1_000 },
  }
  const calls = []
  const result = await runMaintenanceLifecycle('reinstall', {
    requestQuit: async () => { calls.push('quit') },
    waitUntilClosed: async () => await waitForDesktopExitOrTerminate(deps),
    maintain: async () => { calls.push('install'); return { ok: true, code: 0, output: 'installed', command: 'fixture' } },
    restart: async () => { calls.push('restart'); return 12345 },
    verify: async () => { calls.push('verify') },
    publish: async () => {},
  })
  assert.equal(result.phase, 'completed')
  assert.deepEqual(terminated, [desktopProcess.pid])
  assert.deepEqual(calls, ['quit', 'install', 'restart', 'verify'])
})

test('a cancelled job never reaches the force-kill fallback, and an exit at the deadline boundary skips it', async () => {
  const terminated = []
  let clock = 0
  const terminate = async processes => { terminated.push(...processes.map(p => p.pid)) }
  // User cancel during the graceful wait propagates; the fallback must not run.
  await assert.rejects(waitForDesktopExitOrTerminate({
    inspect: async () => [desktopProcess],
    checkCancelled: () => { throw new Error('job cancelled') },
    terminate,
    now: () => clock,
    pause: async () => { clock += 1_000 },
  }), /job cancelled/)
  assert.deepEqual(terminated, [])
  // The app may exit right at the deadline boundary: an empty leftover snapshot means no kill.
  let reads = 0
  await waitForDesktopExitOrTerminate({
    inspect: async () => reads++ === 0 ? [desktopProcess] : [],
    checkCancelled: () => {},
    terminate,
    now: () => 0,
    waitMs: 1,
  })
  assert.deepEqual(terminated, [])
  // A terminate refusal (a windowed Desktop that may be waiting on a user confirmation)
  // propagates as the job's error instead of being retried or swallowed.
  let refusalClock = 0
  await assert.rejects(waitForDesktopExitOrTerminate({
    inspect: async () => [desktopProcess],
    checkCancelled: () => {},
    terminate: async () => { throw new Error('a remaining window or confirmation stays under your control.') },
    now: () => refusalClock,
    pause: async () => { refusalClock += 1_000 },
  }), /stays under your control/)
})

test('inspection failures and explicit cancellation are not retried as shutdown races', async () => {
  const f = exitWait([[]])
  await assert.rejects(waitForDesktopExit({ ...f.deps, inspect: async () => { throw new Error('CIM access denied') } }), /CIM access denied/)
  await assert.rejects(waitForDesktopExit({ ...f.deps, checkCancelled: () => { throw new Error('job cancelled') } }), /job cancelled/)
  assert.equal(f.reads(), 0)
  await assert.rejects(waitForDesktopExit({ ...f.deps, inspect: async () => {
    f.deps.checkCancelled = () => { throw new Error('cancelled during inspection') }
    return []
  }, checkCancelled: () => f.deps.checkCancelled() }), /cancelled during inspection/)
})

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-automatic-maintenance-'))
  t.after(() => {
    assert.equal(dirname(directory), tmpdir())
    rmSync(directory, { recursive: true, force: true })
  })
  const home = join(directory, 'home')
  const root = join(directory, 'desktop')
  const id = options.id ?? 'reinstall-test123'
  const action = options.action ?? 'reinstall'
  const base = join(home, 'dsh-builtin-browser-host', 'maintenance')
  const jobDirectory = join(base, id)
  mkdirSync(join(root, 'resources', 'app', 'lib'), { recursive: true })
  writeFileSync(join(root, 'resources', 'app', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', main: 'lib/main.js', type: 'module' }))
  writeFileSync(join(root, 'resources', 'app', 'lib', 'main.js'), '// private identity fixture')
  mkdirSync(jobDirectory, { recursive: true })
  const plan = {
    version: 1, id, action, dependency: 'file:../../plugin.tgz', root, nodePath: process.execPath, electronNode: false, home,
    directory: jobDirectory, target: { pid: 1234, path: join(root, 'DeepSeek Harness.exe'), command: '"DeepSeek Harness.exe"', started: new Date(Date.now() - 1_000).toISOString() },
    createdAt: new Date().toISOString(),
  }
  const state = { id, action, phase: 'armed', workerPid: 5678, at: new Date().toISOString() }
  const save = () => {
    writeFileSync(join(jobDirectory, 'automatic.json'), JSON.stringify(plan))
    writeFileSync(join(jobDirectory, 'state.json'), JSON.stringify(state))
    writeFileSync(join(base, 'latest.json'), JSON.stringify({ id, directory: jobDirectory }))
  }
  save()
  return { directory, home, root, id, base, jobDirectory, plan, state, save }
}

test('an automatic launch is prohibited in the test process before discovery or broker creation', async () => {
  await assert.rejects(startAutomaticMaintenance('reinstall', 'C:/not-a-real-target'), /forbidden in a test process|requires DSH Desktop on Windows or macOS/)
})

test('committing the current armed job writes a process-bound permission without changing its phase', async t => {
  const f = fixture(t)
  assert.equal(readAutomaticMaintenance(f.home)?.phase, 'armed')
  assert.equal(existsSync(join(f.jobDirectory, 'commit.json')), false)
  await commitAutomaticMaintenance(f.id, f.home)
  const commit = JSON.parse(readFileSync(join(f.jobDirectory, 'commit.json'), 'utf8'))
  assert.equal(commit.id, f.id)
  assert.equal(commit.workerPid, f.state.workerPid)
  assert.ok(Number.isFinite(Date.parse(commit.at)))
  assert.equal(readAutomaticMaintenance(f.home)?.phase, 'armed', 'only the independent worker moves the lifecycle forward')
  await assert.rejects(commitAutomaticMaintenance(f.id, f.home), /EEXIST/, 'a second commit cannot overwrite the permission')
})

test('committing an uninstall job accepts its uninstall job id and writes the permission', async t => {
  const f = fixture(t, { id: 'uninstall-test123', action: 'uninstall' })
  assert.equal(readAutomaticMaintenance(f.home)?.action, 'uninstall')
  await commitAutomaticMaintenance(f.id, f.home)
  const commit = JSON.parse(readFileSync(join(f.jobDirectory, 'commit.json'), 'utf8'))
  assert.equal(commit.id, f.id)
  assert.equal(commit.workerPid, f.state.workerPid)
  await assert.rejects(commitAutomaticMaintenance('install-test123', f.home), /invalid bridge maintenance job id/)
})

test('a Tauri maintenance plan commits only when its target is the runtime executable', async t => {
  const f = fixture(t)
  const root = join(f.directory, 'tauri-install')
  const runtime = join(root, 'runtime', 'win32-x64')
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(runtime, 'electron-rs.json'), JSON.stringify({ identifier: 'dsh-tauri', appName: 'DSH Tauri', binary: 'DSH Tauri.exe' }))
  const mainScript = join(runtime, 'main.cjs')
  Object.assign(f.plan, {
    surface: 'tauri-host', root, runtime, launcher: tauriLauncherExecutable(root),
    dependency: 'absent: original runtime files', target: { ...f.plan.target, path: tauriRuntimeExecutable(runtime), command: `"${tauriRuntimeExecutable(runtime)}" "${'\\\\?\\' + mainScript}" --port 49152 --tauri-identifier dsh-tauri` },
  })
  f.save()
  await commitAutomaticMaintenance(f.id, f.home)
  assert.equal(JSON.parse(readFileSync(join(f.jobDirectory, 'commit.json'), 'utf8')).id, f.id)

  const second = fixture(t)
  Object.assign(second.plan, {
    surface: 'tauri-host', root, runtime, launcher: tauriLauncherExecutable(root),
    dependency: 'absent: original runtime files',
    target: { ...second.plan.target, path: join(root, 'deepseek-harness-desktop.exe') },
  })
  second.save()
  await assert.rejects(commitAutomaticMaintenance(second.id, second.home), /invalid automatic maintenance target process/)
  second.plan.target.path = tauriRuntimeExecutable(runtime)
  second.plan.launcher = join(runtime, 'DSH Tauri.exe')
  second.save()
  await assert.rejects(commitAutomaticMaintenance(second.id, second.home), /invalid automatic maintenance plan paths or target/)
  second.plan.launcher = tauriLauncherExecutable(root)
  second.plan.target.command = `"${tauriRuntimeExecutable(runtime)}" --port 49152 --tauri-identifier dsh-tauri`
  second.save()
  await assert.rejects(commitAutomaticMaintenance(second.id, second.home), /invalid automatic maintenance target process/)
  assert.equal(existsSync(join(second.jobDirectory, 'commit.json')), false)
})

test('a different, finished, cancelled or malformed job cannot be committed', async t => {
  const f = fixture(t)
  await assert.rejects(commitAutomaticMaintenance('../escape', f.home), /invalid.*id/)
  await assert.rejects(commitAutomaticMaintenance('reinstall-another123', f.home), /no longer armed/)
  f.state.phase = 'completed'
  f.save()
  await assert.rejects(commitAutomaticMaintenance(f.id, f.home), /no longer armed/)
  f.state.phase = 'armed'
  f.state.workerPid = -1
  f.save()
  await assert.rejects(commitAutomaticMaintenance(f.id, f.home), /no longer armed/)
  f.state.workerPid = 5678
  f.save()
  writeFileSync(join(f.jobDirectory, 'cancel.json'), '{}')
  await assert.rejects(commitAutomaticMaintenance(f.id, f.home), /cannot be committed/)
  assert.equal(existsSync(join(f.jobDirectory, 'commit.json')), false)
})

test('expired, invalid and future plan creation times do not authorize a quit', async t => {
  const f = fixture(t)
  for (const createdAt of ['invalid', new Date(Date.now() - 31_000).toISOString(), new Date(Date.now() + 60_000).toISOString()]) {
    f.plan.createdAt = createdAt
    f.save()
    await assert.rejects(commitAutomaticMaintenance(f.id, f.home), /invalid or expired/)
  }
  assert.equal(existsSync(join(f.jobDirectory, 'commit.json')), false)
})

test('a plan cannot redirect the job to another executable, process role or directory', async t => {
  const f = fixture(t)
  const original = structuredClone(f.plan)
  const mutations = [
    plan => { plan.target.path = join(f.directory, 'other', 'DeepSeek Harness.exe') },
    plan => { plan.target.pid = 0 },
    plan => { plan.target.started = 'invalid' },
    plan => { plan.target.command += ' --type=renderer' },
    plan => { plan.directory = f.directory },
    plan => { plan.electronNode = 'yes' },
    plan => { plan.action = 'uninstall' },
    plan => { plan.locale = 'invalid' },
  ]
  for (const mutate of mutations) {
    Object.assign(f.plan, structuredClone(original))
    mutate(f.plan)
    f.save()
    await assert.rejects(commitAutomaticMaintenance(f.id, f.home), /invalid/)
  }
  assert.equal(existsSync(join(f.jobDirectory, 'commit.json')), false)
})

test('the durable status reader rejects a latest pointer outside its maintenance directory', t => {
  const f = fixture(t)
  writeFileSync(join(f.base, 'latest.json'), JSON.stringify({ id: f.id, directory: join(f.directory, f.id) }))
  assert.equal(readAutomaticMaintenance(f.home), undefined)
})

test('the independent progress launch is a read-only localized PowerShell request', t => {
  const f = fixture(t)
  const request = maintenanceProgressLaunchOptions(f.id, f.jobDirectory, 'en', 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')
  assert.equal(request.runtimePath, 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')
  assert.equal(request.cwd, f.jobDirectory)
  assert.deepEqual(request.environment, { ELECTRON_RUN_AS_NODE: undefined })
  assert.deepEqual(request.args.slice(0, 8), ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', request.args[7]])
  assert.match(request.args[7], /[\\/]desktop-bridge[\\/]maintenance-progress\.ps1$/)
  assert.deepEqual(request.args.slice(8), ['-StatePath', join(f.jobDirectory, 'state.json'), '-JobId', f.id, '-Locale', 'en'])
  assert.doesNotMatch(request.args.join(' '), /request-desktop-quit|install\.mjs|--restart|taskkill/)
  const defaultLocale = maintenanceProgressLaunchOptions(f.id, f.jobDirectory, undefined, request.runtimePath)
  assert.equal(defaultLocale.args.at(-1), 'zh')
})

test('the progress notification is attempted once and keeps diagnostics separate from maintenance state', async t => {
  const f = fixture(t)
  const before = readFileSync(join(f.jobDirectory, 'state.json'), 'utf8')
  const electronBefore = process.env.ELECTRON_RUN_AS_NODE
  let calls = 0
  const deps = {
    powershellPath: () => 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    helperExists: () => true,
    launch: async options => {
      calls += 1
      assert.equal(options.environment.ELECTRON_RUN_AS_NODE, undefined)
      assert.equal(options.args.at(-1), 'en')
      return { pid: 2468 }
    },
  }
  const result = await startMaintenanceProgressNotification({ jobId: f.id, directory: f.jobDirectory, locale: 'en' }, deps)
  assert.equal(result.started, true)
  assert.equal(result.pid, 2468)
  const duplicate = await startMaintenanceProgressNotification({ jobId: f.id, directory: f.jobDirectory }, deps)
  assert.equal(duplicate.skipped, true)
  assert.equal(calls, 1)
  assert.equal(readFileSync(join(f.jobDirectory, 'state.json'), 'utf8'), before)
  assert.equal(JSON.parse(readFileSync(join(f.jobDirectory, 'progress-notification.json'), 'utf8')).pid, 2468)
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, electronBefore)
})

test('a denied or missing progress window is diagnostic only and does not reject the maintenance flow', async t => {
  for (const reason of ['denied', 'missing']) {
    const f = fixture(t)
    const stateBefore = readFileSync(join(f.jobDirectory, 'state.json'), 'utf8')
    let launches = 0
    const result = await startMaintenanceProgressNotification({ jobId: f.id, directory: f.jobDirectory }, {
      powershellPath: () => 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
      helperExists: () => reason !== 'missing',
      launch: async () => { launches += 1; throw new Error('WMI notification denied') },
    })
    assert.equal(result.started, false)
    assert.match(result.error, reason === 'missing' ? /progress window is unavailable/ : /notification denied/)
    assert.equal(launches, reason === 'missing' ? 0 : 1)
    assert.equal(readFileSync(join(f.jobDirectory, 'state.json'), 'utf8'), stateBefore)
    assert.equal(JSON.parse(readFileSync(join(f.jobDirectory, 'progress-notification.json'), 'utf8')).started, false)
  }
})

test('progress diagnostic I/O failure is swallowed and never launches a second notifier', async t => {
  const f = fixture(t)
  mkdirSync(join(f.jobDirectory, 'progress-notification.json'))
  const result = await startMaintenanceProgressNotification({ jobId: f.id, directory: f.jobDirectory }, {
    powershellPath: () => 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', helperExists: () => true,
    launch: async () => { throw new Error('notification failed') },
  })
  assert.equal(result.started, false)
  assert.match(result.error, /notification failed/)
})

test('the real notification broker remains disabled in the test process', async t => {
  const f = fixture(t)
  const result = await startMaintenanceProgressNotification({ jobId: f.id, directory: f.jobDirectory }, {
    powershellPath: () => 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', helperExists: () => true,
  })
  assert.equal(result.started, false)
  assert.match(result.error, /disabled in tests/)
})

test('a new progress window supersedes the failure windows of earlier jobs', async t => {
  const f = fixture(t)
  const base = dirname(f.jobDirectory)
  for (const [jobId, pid] of [['install-a1b2c3', 1111], ['uninstall-d4e5f6', 2222], ['install-aa00bb', 3333]]) {
    const dir = join(base, jobId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'progress-notification.json'), JSON.stringify({ started: true, at: '2026-11-30T00:00:00.000Z', pid, jobId }))
  }
  const killed = []
  const closed = await closeStaleMaintenanceProgressWindows(f.jobDirectory, {
    execute: async (command, args) => {
      if (command === 'taskkill') { killed.push(args.join(' ')); return { code: 0, output: '', stdout: '' } }
      // The live-process query answers only processes whose command line is the helper's —
      // pid 3333 was reused by an unrelated app and must not be touched.
      return { code: 0, output: '', stdout: JSON.stringify([
        { ProcessId: 1111, CommandLine: 'powershell -File maintenance-progress.ps1 -JobId install-a1b2c3' },
        { ProcessId: 2222, CommandLine: `powershell -File maintenance-progress.ps1 -StatePath ${join(base, 'uninstall-d4e5f6', 'state.json')}` },
        { ProcessId: 9999, CommandLine: 'powershell -File maintenance-progress.ps1 -JobId install-other' },
      ]) }
    },
  })
  if (process.platform === 'win32') {
    assert.equal(closed, 2, 'the two stale windows close; the reused pid does not')
    assert.equal(killed.length, 2)
    assert.ok(killed.some(a => a.includes('1111')))
    assert.ok(killed.some(a => a.includes('2222')))
    assert.ok(killed.every(a => !a.includes('3333') && !a.includes('9999')))
  } else {
    assert.equal(closed, 0, 'the progress window exists on Windows only')
    assert.equal(killed.length, 0)
  }
  // The launch path also closes stale windows before its own notification opens.
  let closeCalls = 0
  const result = await startMaintenanceProgressNotification({ jobId: f.id, directory: f.jobDirectory }, {
    powershellPath: () => 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    helperExists: () => true,
    closeStale: async directory => { closeCalls += 1; assert.equal(directory, f.jobDirectory); return 2 },
    launch: async () => ({ pid: 2468 }),
  })
  assert.equal(result.started, true)
  assert.equal(closeCalls, 1)
})
