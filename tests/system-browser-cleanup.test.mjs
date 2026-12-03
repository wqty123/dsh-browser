import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { BrowserProcessOwnership, inspectProcess, parseWindowsCommandLine } from '../lib/browser-electron/process-ownership.js'
import { SystemBrowserViewHost } from '../lib/browser-electron/system-browser.js'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { sessionWireId, tabWireId } from '../lib/browser/handles.js'
import { createFakeBrowser } from './fixtures/fake-cdp-browser.mjs'

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-owned-process-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  let killed = 0
  const child = Object.assign(new EventEmitter(), { pid: 900007, exitCode: null, signalCode: null,
    kill() { killed++; this.exitCode = 0; queueMicrotask(() => this.emit('exit', 0, null)); return true } })
  const original = { pid: child.pid, created: 'birth-1', executable: process.execPath,
    argv: [process.execPath, `--user-data-dir=${directory}`] }
  let current = original
  const options = { managed: true, inspect: async () => current }
  const ownership = new BrowserProcessOwnership(directory, options)
  return { directory, child, original, options, ownership, get killed() { return killed }, set current(value) { current = value } }
}

test('verified child requires matching PID, birth and exact profile before termination', async t => {
  const s = setup(t)
  await s.ownership.capture(s.child)
  assert.equal(await s.ownership.verify(s.child), true)
  assert.equal(await s.ownership.terminate(s.child), true)
  assert.equal(s.killed, 1)
  assert.equal(await s.ownership.terminate(s.child), false, 'an exited child cannot be killed again')
})

for (const [name, change] of [
  ['reused PID', value => ({ ...value, created: 'birth-2' })],
  ['wrong PID', value => ({ ...value, pid: value.pid + 1 })],
  ['different profile', value => ({ ...value, argv: [process.execPath, '--user-data-dir=/personal'] })],
  ['similar profile prefix', value => ({ ...value, argv: [process.execPath, value.argv[1] + '-other'] })],
  ['duplicate profile switches', value => ({ ...value, argv: [...value.argv, value.argv[1]] })],
  ['unreadable process', () => undefined],
]) test(`cleanup fails closed: ${name}`, async t => {
  const s = setup(t)
  await s.ownership.capture(s.child)
  s.current = change(s.original)
  assert.equal(await s.ownership.terminate(s.child), false)
  assert.equal(s.killed, 0)
})

test('missing identity at spawn, personal mode and inspection errors grant no ownership', async t => {
  const s = setup(t)
  s.current = undefined
  await s.ownership.capture(s.child)
  s.current = s.original
  assert.equal(await s.ownership.terminate(s.child), false)
  const personal = new BrowserProcessOwnership(s.directory, { ...s.options, managed: false })
  await personal.capture(s.child)
  assert.equal(await personal.terminate(s.child), false)
  const denied = new BrowserProcessOwnership(s.directory, { managed: true, inspect: async () => { throw Error('denied') } })
  await denied.capture(s.child)
  assert.equal(await denied.terminate(s.child), false)
  assert.equal(s.killed, 0)
})

for (const argv of [[], [process.execPath], [process.execPath, '--user-data-dir'],
  [process.execPath, '--user-data-dir=', '--user-data-dir=']]) {
  test(`incomplete launch arguments grant no cleanup authority: ${JSON.stringify(argv)}`, async t => {
    const s = setup(t)
    s.current = { ...s.original, argv }
    await s.ownership.capture(s.child)
    assert.equal(await s.ownership.terminate(s.child), false)
    assert.equal(s.killed, 0)
  })
}

test('default personal profile is never a managed cleanup target', async t => {
  const s = setup(t), windows = process.platform === 'win32'
  if (process.platform === 'darwin') { t.skip('macOS identity inspection is fail-closed'); return }
  const variable = windows ? 'LOCALAPPDATA' : 'XDG_CONFIG_HOME', previous = process.env[variable]
  process.env[variable] = s.directory
  t.after(() => { if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous })
  const personal = windows ? join(s.directory, 'Microsoft', 'Edge', 'User Data') : join(s.directory, 'microsoft-edge')
  mkdirSync(personal, { recursive: true })
  s.current = { ...s.original, argv: [process.execPath, `--user-data-dir=${personal}`] }
  const ownership = new BrowserProcessOwnership(personal, s.options)
  await ownership.capture(s.child)
  assert.equal(await ownership.terminate(s.child), false)
  assert.equal(s.killed, 0)
})

test('real OS inspection identifies and terminates only a separately spawned test child', {
  skip: !['linux', 'win32'].includes(process.platform) && 'unsupported inspection platform fails closed',
  timeout: 120000,
}, async t => {
  const s = setup(t)
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/owned-process-child.mjs', import.meta.url)), `--user-data-dir=${s.directory}`, 'space and 中文', 'quote"inside', 'trailing\\'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
  const [reported] = await Promise.race([once(child, 'message'), once(child, 'exit').then(([code]) => { throw new Error(`inspection fixture exited before reporting its identity (${code})`) })])
  assert.equal(reported.pid, child.pid)
  const failures = []
  const identity = await inspectProcess(child.pid, reason => failures.push(reason))
  assert.equal(identity?.pid, child.pid, failures.join('\n'))
  assert.equal(identity.executable.toLowerCase(), reported.executable.toLowerCase())
  assert.deepEqual(identity.argv, reported.argv)
  assert.ok(identity.created)
  const ownership = new BrowserProcessOwnership(s.directory, { managed: true })
  await ownership.capture(child)
  assert.equal(await ownership.verify(child), true)
  const exited = once(child, 'exit')
  assert.equal(await ownership.terminate(child), true)
  await exited
  assert.equal(await ownership.verify(child), false)
})

test('Windows command-line parsing preserves quoted profile paths and escaped arguments', () => {
  assert.deepEqual(parseWindowsCommandLine(String.raw`"C:\Program Files\node.exe" "" "--user-data-dir=C:\Users\中文 space\profile" a\\\"b "quoted""word"`),
    ['C:\\Program Files\\node.exe', '', '--user-data-dir=C:\\Users\\中文 space\\profile', 'a\\"b', 'quoted"word'])
  assert.deepEqual(parseWindowsCommandLine(''), [])
  assert.deepEqual(parseWindowsCommandLine('node.exe\t--user-data-dir="C:\\with spaces\\profile"'), ['node.exe', '--user-data-dir=C:\\with spaces\\profile'])
})

test('Windows inspection validates CIM output and fails closed with diagnostics on rejection or timeout', () => {
  const substitute = `import assert from 'node:assert/strict';
    export function execFile() {}
    execFile[Symbol.for('nodejs.util.promisify.custom')] = async (file, args, options) => {
      assert.equal(options.windowsHide, true); assert.equal(options.timeout, 15000);
      assert.equal(options.env.DSH_INSPECT_PID, '123');
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert.match(script, /Get-CimInstance Win32_Process/); assert.doesNotMatch(script, /Add-Type/);
      if (globalThis.inspectionCase === 'timeout') throw new Error('inspection timed out');
      if (globalThis.inspectionCase === 'malformed') return { stdout: '{' };
      return { stdout: '\\uFEFF' + JSON.stringify({ pid: globalThis.inspectionCase === 'wrong-pid' ? 124 : 123,
        created: 'creation-ticks', executable: 'C:/node.exe', commandLine: 'node.exe --user-data-dir="C:/profile space"' }) };
    };`
  const loader = `export function resolve(specifier, context, next) {
    if (specifier === './windows-system.js') return { url: 'data:text/javascript,export function windowsPowerShellPath() { return "powershell.exe" }', shortCircuit: true };
    return specifier === 'node:child_process' ? { url: ${JSON.stringify('data:text/javascript,' + encodeURIComponent(substitute))}, shortCircuit: true } : next(specifier, context)
  }`
  const program = `import assert from 'node:assert/strict'; import { register } from 'node:module';
    register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(loader))});
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { inspectProcess } = await import(${JSON.stringify(new URL('../lib/browser-electron/process-ownership.js', import.meta.url).href)});
    for (const kind of ['valid', 'wrong-pid', 'malformed', 'timeout']) {
      globalThis.inspectionCase = kind; const failures = [];
      const result = await inspectProcess(123, reason => failures.push(reason));
      if (kind === 'valid') { assert.equal(result.pid, 123); assert.equal(result.created, 'creation-ticks');
        assert.deepEqual(result.argv, ['node.exe', '--user-data-dir=C:/profile space']); assert.deepEqual(failures, []); }
      else { assert.equal(result, undefined); assert.equal(failures.length, 1); }
    }
    for (const pid of [0, -1, NaN]) assert.equal(await inspectProcess(pid), undefined);`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
})

async function until(predicate) {
  const end = Date.now() + 3000
  while (!predicate()) { if (Date.now() > end) throw Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 10)) }
}

async function carrier(t, { adopted = false, managed = true, endpointPid, blanks, browserOptions, beforeLaunch } = {}) {
  const s = setup(t)
  const browser = createFakeBrowser({ browserName: adopted ? 'Chrome/157' : 'Fake/1', browserPid: endpointPid ?? s.child.pid, blanks, ...browserOptions })
  await browser.listen()
  t.after(() => browser.kill())
  const portFile = join(s.directory, 'DevToolsActivePort')
  if (adopted) writeFileSync(portFile, `${browser.port}\n`)
  const host = new SystemBrowserViewHost({ kind: 'edge', path: process.execPath }, s.directory, [], undefined,
    () => { writeFileSync(portFile, `${browser.port}\n`); return s.child }, 'auto', () => false, undefined, { ...s.options, managed })
  t.after(() => { s.child.exitCode = 0; host.dispose() })
  beforeLaunch?.(s)
  const scope = sessionWireId({ owner: 'task-a', session: 'main' })
  const id = tabWireId({ owner: 'task-a', session: 'main', tab: 'view' })
  const view = host.createView(id)
  await view.sendCommand('Runtime.evaluate', { expression: '1' })
  return { s, browser, host, view, scope, id }
}

for (const mode of [{ adopted: true }, { managed: false }, { endpointPid: 900008 }]) {
  test(`borrowed, personal or mismatched endpoint is never closed: ${JSON.stringify(mode)}`, async t => {
    const { s, browser, host, view } = await carrier(t, mode)
    host.destroyView(view)
    await until(() => browser.commands.some(command => command.method === 'Target.detachFromTarget'))
    host.dispose()
    await until(() => !host.client)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(browser.commands.some(command => command.method === 'Browser.close'), false)
    assert.deepEqual(browser.closed, [])
    assert.equal(s.killed, 0)
  })
}

test('releasePage closes this conversation\'s pages only on an owned endpoint', async t => {
  const { browser, host, view, scope } = await carrier(t)
  await view.sendCommand('Runtime.evaluate', { expression: '1' })
  const target = browser.created.at(-1)
  await host.releasePage(scope)
  assert.deepEqual(browser.closed, [target])
})

for (const mode of [{ adopted: true }, { managed: false }, { endpointPid: 900008 }]) {
  test(`releasePage never closes a borrowed, personal or mismatched endpoint: ${JSON.stringify(mode)}`, async t => {
    const { browser, host, view, scope } = await carrier(t, mode)
    await view.sendCommand('Runtime.evaluate', { expression: '1' })
    await host.releasePage(scope)
    assert.deepEqual(browser.closed, [])
  })
}

test('owned endpoint is gracefully closed only after fresh identity verification', async t => {
  const { browser, host } = await carrier(t)
  host.dispose()
  await until(() => browser.commands.some(command => command.method === 'Browser.close'))
  const methods = browser.commands.map(command => command.method)
  assert.ok(methods.lastIndexOf('SystemInfo.getProcessInfo') < methods.indexOf('Browser.close'))
})

test('dispose stays unsettled until the owned browser process exits', async t => {
  const { s, browser, host } = await carrier(t)
  const disposal = host.dispose()
  let settled = false
  void Promise.resolve(disposal).then(() => { settled = true })
  await until(() => browser.commands.some(command => command.method === 'Browser.close'))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(settled, false)
  s.child.exitCode = 0
  s.child.emit('exit', 0, null)
  await disposal
  assert.equal(settled, true)
})

test('dispose stays unsettled until the CDP close handshake finishes', async t => {
  const { s, browser, host } = await carrier(t, { browserOptions: { closeReplyDelayMs: 150 } })
  const disposal = host.dispose()
  let settled = false
  void Promise.resolve(disposal).then(() => { settled = true })
  await until(() => browser.commands.some(command => command.method === 'Browser.close'))
  s.child.exitCode = 0
  s.child.emit('exit', 0, null)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(settled, false)
  await disposal
  assert.equal(settled, true)
})

test('dispose bounds the CDP close handshake when the endpoint never answers it', async t => {
  const { s, host } = await carrier(t, { browserOptions: { ignoreClose: true } })
  s.child.exitCode = 0
  const started = Date.now()
  await host.dispose()
  assert.ok(Date.now() - started < 2500)
})

test('launcher scripts that exec the browser are captured after the image replacement', async t => {
  let state
  const { browser, host } = await carrier(t, {
    beforeLaunch(s) {
      state = s
      s.current = { ...s.original, executable: '/usr/bin/dash', argv: ['/bin/sh', 'google-chrome', `--user-data-dir=${s.directory}`] }
    },
    browserOptions: {
      respond(message) {
        if (message.method === 'Target.setDiscoverTargets') {
          state.current = { ...state.original, executable: '/opt/browser/chrome', argv: ['/opt/browser/chrome', '--disable-infobars', `--user-data-dir=${state.directory}`] }
        }
        return undefined
      },
    },
  })
  host.dispose()
  await until(() => browser.commands.some(command => command.method === 'Browser.close'))
})

test('changed ownership at teardown prevents browser-wide close and force cleanup', async t => {
  const { s, browser, host } = await carrier(t)
  s.current = { ...s.original, created: 'recycled' }
  host.dispose()
  assert.equal(await host.stopChild(s.child), false)
  assert.equal(s.killed, 0)
  assert.equal(browser.commands.some(command => command.method === 'Browser.close'), false)
  assert.equal(host.connectionStatus().launch.cleanup, 'ownership-unverified')
})

test('automatic teardown detaches; only explicit close can close an agent-created tab', async t => {
  const { s, browser, host, view, scope, id } = await carrier(t, { adopted: true })
  for (const method of ['Browser.close', 'Target.closeTarget', 'Page.close']) await assert.rejects(view.sendCommand(method), /explicit tab close/)
  host.destroyView(view)
  await until(() => browser.commands.some(command => command.method === 'Target.detachFromTarget'))
  assert.deepEqual(browser.closed, [])
  const same = host.createView(id)
  await same.sendCommand('Runtime.evaluate', { expression: '2' })
  const agentTarget = browser.created.at(-1)
  const otherScope = sessionWireId({ owner: 'task-b', session: 'main' })
  await assert.rejects(host.closePage(tabWireId({ owner: 'task-b', session: 'main', tab: `page:${agentTarget}` }), otherScope), /owner\/session/)
  assert.deepEqual(browser.closed, [])
  await host.closePage(id, scope)
  assert.deepEqual(browser.closed, [agentTarget])
  const personalId = tabWireId({ owner: 'task-a', session: 'main', tab: 'page:personal-existing' })
  const personal = await host.adoptPage(personalId, scope)
  await assert.rejects(host.closePage(personalId, scope), /detach-only/)
  host.destroyView(personal)
  await assert.rejects(host.closePage(tabWireId({ owner: 'other', session: 'elsewhere', tab: 'page:personal-existing' }), scope), /owner\/session/)
  host.dispose()
  assert.deepEqual(browser.closed, [agentTarget])
  assert.equal(s.killed, 0)
})

for (const detach of [false, true]) test(`automatically adopted blank targets are owned across detach (${detach})`, async t => {
  const { browser, host, view, scope, id } = await carrier(t, { adopted: true, blanks: ['startup-blank'] })
  assert.deepEqual(browser.created, [])
  assert.deepEqual(browser.attached, ['startup-blank'])
  if (detach) {
    host.destroyView(view)
    await until(() => browser.commands.some(command => command.method === 'Target.detachFromTarget'))
    assert.deepEqual(browser.closed, [])
  }
  await host.closePage(detach ? tabWireId({ owner: 'task-a', session: 'main', tab: 'page:startup-blank' }) : id, scope)
  assert.deepEqual(browser.closed, ['startup-blank'])
  assert.equal(browser.commands.some(command => ['Page.bringToFront', 'Input.dispatchMouseEvent', 'Browser.setWindowBounds'].includes(command.method)), false)
})

test('explicitly adopted personal blank targets remain detach-only', async t => {
  const { browser, host, scope } = await carrier(t, { adopted: true })
  const id = tabWireId({ owner: 'task-a', session: 'main', tab: 'page:personal-blank' })
  const view = await host.adoptPage(id, scope)
  await assert.rejects(host.closePage(id, scope), /detach-only/)
  host.destroyView(view)
  await until(() => browser.commands.some(command => command.method === 'Target.detachFromTarget'))
  assert.deepEqual(browser.closed, [])
})

test('provider explicit close reaches the owned target and preserves the logical tab on refusal', async t => {
  const { browser, host } = await carrier(t, { adopted: true })
  const provider = new ElectronBrowserProvider(host, {})
  t.after(() => provider.dispose())
  const session = await provider.open('explicit-close-owner')
  await provider.execute(session, { script: '1' })
  const [tab] = await provider.listTabs(session)
  const target = browser.created.at(-1)
  const close = host.closePage.bind(host)
  host.closePage = async () => { throw Error('refused close') }
  await assert.rejects(provider.closeTab(session, tab.id), /refused close/)
  assert.equal((await provider.listTabs(session))[0].id, tab.id)
  assert.deepEqual(browser.closed, [])
  host.closePage = close
  await provider.closeTab(session, tab.id)
  assert.deepEqual(browser.closed, [target])
  await provider.close(session)
  assert.deepEqual(browser.closed, [target])
})

test('real managed-browser teardown leaves another running browser and its tabs alive', {
  skip: !process.env.DSH_TEST_CHROME && 'set DSH_TEST_CHROME to a Chromium executable', timeout: 60000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-real-isolation-'))
  const browser = { kind: 'chrome', path: process.env.DSH_TEST_CHROME }
  const otherDir = join(root, 'personal'), managedDir = join(root, 'managed')
  mkdirSync(otherDir); mkdirSync(managedDir)
  const extra = process.platform === 'linux' ? ['--no-sandbox'] : []
  const other = new SystemBrowserViewHost(browser, otherDir, extra, undefined, undefined, 'always')
  const owned = new SystemBrowserViewHost(browser, managedDir, extra, undefined, undefined, 'always', () => false, undefined, { managed: true })
  let otherChild, ownedChild
  t.after(async () => {
    const children = new Set([otherChild, ownedChild, other.child, owned.child])
    other.dispose(); owned.dispose()
    for (const child of children) if (child?.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
    rmSync(root, { recursive: true, force: true })
  })
  const personal = other.createView()
  await personal.sendCommand('Runtime.evaluate', { expression: 'globalThis.survives = 123' })
  otherChild = other.child
  await owned.createView().sendCommand('Runtime.evaluate', { expression: '1' })
  ownedChild = owned.child
  assert.notEqual(ownedChild.pid, otherChild.pid)
  const exited = once(ownedChild, 'exit')
  owned.dispose()
  await exited
  assert.equal(otherChild.exitCode, null)
  assert.equal(otherChild.signalCode, null)
  const result = await personal.sendCommand('Runtime.evaluate', { expression: 'globalThis.survives', returnByValue: true })
  assert.equal(result.result.value, 123)
})
