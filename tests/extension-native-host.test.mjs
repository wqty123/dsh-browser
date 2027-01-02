import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { encode, decoder, MAX_FRAME, MAX_MESSAGE, chunkMessage, Reassembler, send } from '../native-host/protocol.mjs'
import { createLeadingBomFilter, serve, pair, saveConfiguration } from '../native-host/host.mjs'
import { NativeBrowserClient, proof } from '../native-host/client.mjs'
import { install, posixLauncherSource, registration, secureWindowsDirectory } from '../native-host/install.mjs'
import { AUTH_TIMEOUT_MS, NATIVE_FILES } from '../browser-extension/constants.mjs'

const extensionId = 'a'.repeat(32)

test('Windows directory hardening writes and verifies only the DACL, without owner or SACL changes', () => {
  const directory = String.raw`C:\Users\test user\native-host`
  let calls = 0
  secureWindowsDirectory(directory, (command, args, options) => {
    calls++
    assert.equal(command, 'powershell.exe')
    assert.equal(options.env.DSH_NATIVE_DIR, directory)
    assert.equal(options.windowsHide, true)
    const script = args.at(-1)
    assert.match(script, /\$ErrorActionPreference='Stop'/)
    assert.equal(script.match(/\.GetAccessControl\('Access'\)/g)?.length, 2)
    assert.doesNotMatch(script, /SetOwner|Set-Acl|DirectorySecurity|Sacl|Audit|AccessControlSections.*All/i)
    assert.match(script, /SetAccessRuleProtection\(\$true,\$false\)/)
    assert.match(script, /RemoveAccessRuleSpecific\(\$existing\)/)
    assert.match(script, /'FullControl','ContainerInherit,ObjectInherit','None','Allow'/)
    assert.match(script, /\$d\.SetAccessControl\(\$acl\)/)
    for (const property of ['AreAccessRulesProtected', 'IsInherited', 'IdentityReference.Value', 'AccessControlType', 'FileSystemRights', 'InheritanceFlags', 'PropagationFlags']) {
      assert.ok(script.includes(property), property)
    }
    assert.match(script, /\$rules\.Count -ne 1/)
    assert.match(script, /throw 'Native-host directory DACL verification failed'/)
  })
  assert.equal(calls, 1)
})

test('Windows directory hardening fails closed on permission or verification errors', () => {
  for (const message of ['Permission denied', 'Native-host directory DACL verification failed']) {
    const error = new Error(message)
    assert.throws(() => secureWindowsDirectory('directory', () => { throw error }), value => value === error)
  }
})

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-ext-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'config.json')
  const config = { browser: 'edge', extensionId, secret: 'b'.repeat(64), label: 'Controlled test profile', pairDigest: createHash('sha256').update('one-time-test').digest('hex'), pairExpires: Date.now() + 10000 }
  saveConfiguration(path, config)
  return { directory, path, config }
}

test('bounded native framing supports fragmentation/coalescing and fails closed on invalid data', () => {
  const values = [], errors = [], frames = decoder(value => values.push(value), error => errors.push(error))
  const data = Buffer.concat([encode({ a: '你好' }), encode({ b: 2 })])
  for (const byte of data) frames.push(Buffer.from([byte]))
  frames.end()
  assert.deepEqual(values, [{ a: '你好' }, { b: 2 }]); assert.equal(errors.length, 0)
  for (const size of [0, MAX_FRAME + 1, 0xffffffff]) {
    const errors = [], frames = decoder(() => assert.fail(), error => errors.push(error)), header = Buffer.alloc(4)
    header.writeUInt32LE(size); frames.push(header); frames.push(Buffer.alloc(100)); assert.equal(errors.length, 1)
  }
  for (const body of [Buffer.from('[]'), Buffer.from('{broken}'), Buffer.from([0xff])]) {
    const header = Buffer.alloc(4); header.writeUInt32LE(body.length)
    let error; decoder(() => assert.fail(), value => { error = value }).push(Buffer.concat([header, body])); assert.ok(error)
  }
  let truncated; const partial = decoder(() => assert.fail(), error => { truncated = error }); partial.push(Buffer.from([1])); partial.end(); assert.match(truncated.message, /truncated/)
})

test('Windows native input strips an optional leading UTF-8 BOM across packet boundaries', () => {
  const message = { type: 'hello', installId: 'a'.repeat(36), browser: 'edge' }
  const payload = encode(message)
  const bom = Buffer.from([0xef, 0xbb, 0xbf])
  const decodeThrough = (platform, chunks) => {
    const values = [], errors = [], frames = decoder(value => values.push(value), error => errors.push(error))
    const filter = createLeadingBomFilter(platform)
    for (const chunk of chunks) {
      const filtered = filter.push(chunk)
      if (filtered.length > 0) frames.push(filtered)
    }
    const tail = filter.flush()
    if (tail.length > 0) frames.push(tail)
    frames.end()
    return { values, errors }
  }
  // No BOM: unchanged on Windows.
  let result = decodeThrough('win32', [payload])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.values, [message])
  // Complete BOM in the first packet.
  result = decodeThrough('win32', [Buffer.concat([bom, payload])])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.values, [message])
  // BOM split across one-byte reads, with the frame itself fragmented as well.
  const split = Math.floor(payload.length / 2)
  result = decodeThrough('win32', [
    bom.subarray(0, 1),
    bom.subarray(1, 2),
    Buffer.concat([bom.subarray(2), payload.subarray(0, split)]),
    payload.subarray(split),
  ])
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.values, [message])
  // Non-Windows platforms keep the bytes untouched (the BOM is not silently consumed).
  const passthrough = createLeadingBomFilter('linux').push(Buffer.concat([bom, payload]))
  assert.deepEqual(passthrough, Buffer.concat([bom, payload]))
})

test('chunking bounds aggregate size and rejects duplicate, reordered and invalid chunks', () => {
  const message = { type: 'result', id: 'test', value: '你好'.repeat(100000) }
  const parts = chunkMessage(message), chunks = new Reassembler()
  let result
  for (const part of parts) { assert.ok(encode(part).length <= MAX_FRAME + 4); result = chunks.accept(part) }
  assert.deepEqual(result, message)
  assert.throws(() => new Reassembler().accept(parts[1]), /unexpected/)
  const duplicate = new Reassembler(); duplicate.accept(parts[0]); assert.throws(() => duplicate.accept(parts[0]), /order/)
  assert.throws(() => chunkMessage({ id: 'oversize', value: 'x'.repeat(MAX_MESSAGE) }), /limit/)
  assert.throws(() => new Reassembler().accept({ type: 'chunk', id: 'x', index: 0, total: 257, data: '' }), /invalid/)
})

test('pairing is one-time, expiring, profile-bound and exact-origin allowlisted', async t => {
  const { path, config } = fixture(t), installId = randomUUID()
  assert.throws(() => pair(path, 'wrong', installId), /invalid/)
  assert.equal(pair(path, 'one-time-test', installId).installId, installId)
  assert.throws(() => pair(path, 'one-time-test', randomUUID()), /used/)
  saveConfiguration(path, { ...config, pairExpires: Date.now() - 1 })
  assert.throws(() => pair(path, 'one-time-test', installId), /expired/)
  for (const origin of [undefined, 'https://example.test/', `chrome-extension://${'c'.repeat(32)}/`, `chrome-extension://${extensionId}/suffix`]) {
    await assert.rejects(serve({ input: new PassThrough(), output: new PassThrough(), configPath: path, origin }), /origin/)
  }
})

test('the native host pings the extension port so the MV3 worker never suspends', async t => {
  const { path } = fixture(t)
  const input = new PassThrough(), output = new PassThrough(), pings = []
  output.on('data', (() => { const frames = decoder(message => { if (message.type === 'ping') pings.push(message) }, error => assert.fail(error.message)); return value => frames.push(value) })())
  const host = await serve({ input, output, configPath: path, origin: `chrome-extension://${extensionId}/`, keepaliveIntervalMs: 25 })
  t.after(() => host.stop())
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.ok(pings.length >= 3)
  host.stop()
  const seen = pings.length
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(pings.length, seen)
})

test('authenticated native relay carries chunked debugger responses, refuses unauthenticated/replayed proof and revokes', async t => {
  const { directory, path } = fixture(t), installId = randomUUID()
  pair(path, 'one-time-test', installId)
  const input = new PassThrough(), output = new PassThrough(), statuses = []
  let readyResolve; const ready = new Promise(resolve => { readyResolve = resolve })
  output.on('data', (() => { const frames = decoder(message => {
    if (message.type === 'status') { statuses.push(message); if (message.state === 'connected') readyResolve() }
    if (message.type === 'request') {
      const value = { echo: message.operation, image: 'x'.repeat(600000) }
      for (const part of chunkMessage({ type: 'result', id: message.id, value })) send(input, part)
    }
  }, error => assert.fail(error.message)); return value => frames.push(value) })())
  const host = await serve({ input, output, configPath: path, origin: `chrome-extension://${extensionId}/` })
  t.after(() => host.stop())
  send(input, { type: 'hello', installId, browser: 'edge' }); await ready
  const descriptor = JSON.parse(readFileSync(join(directory, 'relay.json'), 'utf8'))
  async function invalid(authenticate) {
    const socket = createConnection(descriptor.endpoint), challenge = await new Promise(resolve => {
      socket.once('data', data => decoder(resolve, error => assert.fail(error.message)).push(data))
    })
    const closed = once(socket, 'close')
    send(socket, authenticate(challenge)); await closed
    return challenge
  }
  const challenge = await invalid(() => ({ type: 'request', id: 'not-authenticated', operation: { kind: 'close', tabId: 1 } }))
  const oldProof = proof('b'.repeat(64), challenge.nonce, challenge.epoch, installId)
  await invalid(() => ({ type: 'auth', proof: oldProof }))
  const client = new NativeBrowserClient(directory, 'edge'); t.after(() => client.dispose())
  assert.equal(client.status().state, 'not-connected')
  const result = await client.request({ kind: 'cdp', scope: 's', method: 'Page.captureScreenshot' })
  assert.equal(result.image.length, 600000); assert.equal(client.status().state, 'connected')
  assert.equal(client.status().profile, 'Controlled test profile')
  const disconnected = new Promise(resolve => client.onEvent(event => { if (event.method === 'transport.disconnected') resolve() }))
  const current = JSON.parse(readFileSync(path, 'utf8')); saveConfiguration(path, { ...current, secret: 'c'.repeat(64), installId: undefined })
  await disconnected
  assert.equal(client.status().state, 'not-paired')
})

test('runtime transport status does not claim readiness for missing, unpaired or wrong browser config', async t => {
  const { path, directory } = fixture(t)
  const client = new NativeBrowserClient(directory, 'edge'); t.after(() => client.dispose())
  assert.equal(client.status().state, 'not-paired')
  await assert.rejects(client.request({ kind: 'list', scope: 's' }), /not paired/)
  pair(path, 'one-time-test', randomUUID())
  const wrong = new NativeBrowserClient(directory, 'chrome'); t.after(() => wrong.dispose())
  await assert.rejects(wrong.connect(), /Extension is not connected.*does not start a separate DSH browser profile/)
  const absent = new NativeBrowserClient(join(directory, 'absent'), 'edge'); t.after(() => absent.dispose())
  assert.equal(absent.status().connected, false)
})

test('native registration is per-user and browser-specific on Windows, macOS and Linux', () => {
  assert.equal(registration('edge', 'manifest', { platform: 'win32' }).registry, 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.dsh.browser.edge')
  assert.equal(registration('chrome', 'manifest', { platform: 'win32' }).registry, 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.dsh.browser.chrome')
  assert.equal(registration('edge', 'manifest', { platform: 'darwin', home: '/user' }).file, '/user/Library/Application Support/Microsoft Edge/NativeMessagingHosts/com.dsh.browser.edge.json')
  assert.equal(registration('chrome', 'manifest', { platform: 'darwin', home: '/user' }).file, '/user/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.dsh.browser.chrome.json')
  assert.equal(registration('chrome', 'manifest', { platform: 'linux', home: '/user', xdg: '/xdg' }).file, '/xdg/google-chrome/NativeMessagingHosts/com.dsh.browser.chrome.json')
  assert.equal(registration('edge', 'manifest', { platform: 'linux', home: '/user', xdg: '' }).file, '/user/.config/microsoft-edge/NativeMessagingHosts/com.dsh.browser.edge.json')
  assert.throws(() => registration('edge', 'manifest', { platform: 'unknown' }), /unsupported/)
})

test('a wedged relay pipe fails the connect phase on its own deadline instead of hanging the read', { skip: process.platform !== 'win32' }, async t => {
  const { path, directory } = fixture(t)
  pair(path, 'one-time-test', randomUUID())
  // A single-instance named pipe whose only instance is held by a disconnected client:
  // every later connect blocks in WaitNamedPipe indefinitely, exactly the stale-relay
  // wedge seen in the field.
  const name = 'dsh-browser-wedged-' + randomUUID().slice(0, 8)
  const endpoint = '\\\\.\\pipe\\' + name
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command',
    `$s = New-Object System.IO.Pipes.NamedPipeServerStream('${name}','InOut',1); ` +
    `$c = New-Object System.IO.Pipes.NamedPipeClientStream('.','${name}','InOut'); ` +
    '$s.WaitForConnectionAsync() | Out-Null; $c.Connect(); Start-Sleep -Seconds 60'], { windowsHide: true })
  t.after(() => holder.kill())
  saveConfiguration(join(directory, NATIVE_FILES.relay), { endpoint: '\\\\.\\pipe\\' + name, epoch: 'e'.repeat(36) })
  // The held instance exists only once the PowerShell host has created the pipe and the
  // client has connected to it — poll a raw connect until it stops failing ENOENT.
  for (let i = 0; i < 60; i++) {
    const state = await new Promise(resolve => {
      const s = createConnection(endpoint)
      s.once('connect', () => { s.destroy(); resolve('open') })
      s.on('error', () => resolve('closed'))
      setTimeout(() => { s.destroy(); resolve('blocked') }, 500)
    })
    if (state === 'blocked') break
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  const client = new NativeBrowserClient(directory, 'edge'); t.after(() => client.dispose())
  const started = Date.now()
  await assert.rejects(client.connect(), /connect timed out/)
  assert.ok(Date.now() - started < AUTH_TIMEOUT_MS, 'connect must fail on the connect deadline, not the auth timeout')
})

test('POSIX native host launcher sets ELECTRON_RUN_AS_NODE=1', { skip: process.platform === 'win32' }, t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-posix-native-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  install({ browser: 'chrome', directory, register: false })
  const launcher = readFileSync(join(directory, 'dsh-browser-native'), 'utf8')
  assert.match(launcher, /^#!\/bin\/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec /)
})

/** Platform-independent #487 regression: the exporter is deterministic even where install() picks a Windows launcher. */
test('POSIX launcher source exports ELECTRON_RUN_AS_NODE and preserves quoted paths and arguments', () => {
  const nodePath = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
  const hostScript = '/Users/test user/dsh-builtin-browser/native-host/host.mjs'
  const configPath = "/Users/test user/Library/Application Support/Chrome/a'b/config.json"
  const script = posixLauncherSource(nodePath, hostScript, configPath)
  assert.match(script, /^#!\/bin\/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec /u)
  assert.ok(script.includes(`exec '${nodePath}' '${hostScript}' --config `), 'spaced node and host paths remain single-quoted')
  assert.ok(script.includes("a'\\''b/config.json' \"$@\"\n"), 'single quotes in config paths are escaped for sh and arguments pass through')
})
