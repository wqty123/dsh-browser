// The signed-Windows packed install, from the alpha3 failure:
//   refusing to rebuild from an archive that cannot be verified: the archive is not usable:
//   lib/native/win32-x64/frame-forwarding.node: unpacked size does not match the header
//
// The official build signs the modules in app.asar.unpacked AFTER the archive is packed, so the
// header records the unsigned image size while the file on disk carries an appended Authenticode
// certificate table. These tests drive the real installer over packed fixtures: a signed entry must
// pass validation and be extracted with its signature intact, while a larger file that is NOT a
// valid certificate overlay — appended garbage, a truncated table, a wrong directory pointer —
// stays refused.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInstallerSandbox } from './helpers/installer-sandbox.mjs'
import { MAIN_BODY, manifestFor, signedPeImage, writeAsar } from './fake-asar.mjs'

const sandbox = createInstallerSandbox()
after(() => sandbox.close())

const repo = fileURLToPath(new URL('..', import.meta.url))
const script = join(repo, 'desktop-bridge', 'install.mjs')
const NATIVE = 'lib/native/win32-x64/frame-forwarding.node'

function makePacked(root, nativeEntry) {
  writeAsar(join(root, 'resources', 'app.asar'), {
    'package.json': manifestFor('@deepseek-ai/dsh-desktop'),
    'lib/main.js': MAIN_BODY,
    [NATIVE]: nativeEntry,
  })
  return root
}

const run = args => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe', windowsHide: true, env: sandbox.env() }) }
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

test('a signed unpacked native installs and keeps its signature bytes', () => {
  const root = sandbox.temp('dsh-signed-')
  const signed = signedPeImage()
  makePacked(root, { unpacked: true, contents: signed.bytes, size: signed.imageSize })
  const result = run([root])
  assert.equal(result.code, 0, result.out)
  assert.match(result.out, /packed layout detected/)
  // The extracted module is byte-for-byte the signed file — the certificate table is part of it.
  assert.deepEqual(readFileSync(join(root, 'resources', 'app', ...NATIVE.split('/'))), signed.bytes)
  assert.equal(existsSync(join(root, 'resources', 'app.asar.before-bridge')), true)
  assert.equal(existsSync(join(root, 'resources', 'app.asar')), false)
})

test('an unpacked native grown by garbage instead of a signature is refused', () => {
  const root = sandbox.temp('dsh-padded-')
  const signed = signedPeImage()
  const garbage = Buffer.concat([signed.bytes.subarray(0, signed.imageSize), Buffer.alloc(64, 0x41)])
  makePacked(root, { unpacked: true, contents: garbage, size: signed.imageSize })
  const result = run([root])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
  assert.equal(existsSync(join(root, 'resources', 'app', 'lib', 'main.js')), false)
  assert.equal(existsSync(join(root, 'resources', 'app.asar')), true)
})

test('a certificate table that does not end at the file size is refused', () => {
  const root = sandbox.temp('dsh-oversize-')
  const signed = signedPeImage()
  // Same structure as a real signature, but the file keeps growing past the table.
  const oversize = Buffer.concat([signed.bytes, Buffer.alloc(16, 0x5a)])
  makePacked(root, { unpacked: true, contents: oversize, size: signed.imageSize })
  const result = run([root])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
})

test('a certificate table starting mid-image is refused', () => {
  const root = sandbox.temp('dsh-midimage-')
  const signed = signedPeImage()
  // Point the security directory inside the declared image: the grown part is not a signature.
  const moved = Buffer.from(signed.bytes)
  moved.writeUInt32LE(128, 0x98 + 112 + 4 * 8)
  makePacked(root, { unpacked: true, contents: moved, size: signed.imageSize })
  const result = run([root])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
})

test('a certificate table with an unknown entry type is refused', () => {
  const root = sandbox.temp('dsh-unknowncert-')
  const signed = signedPeImage()
  const unknown = Buffer.from(signed.bytes)
  unknown.writeUInt16LE(0x9999, signed.imageSize + 6)
  makePacked(root, { unpacked: true, contents: unknown, size: signed.imageSize })
  const result = run([root])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
})

test('a certificate table whose entry carries no certificate is refused', () => {
  const root = sandbox.temp('dsh-emptycert-')
  const signed = signedPeImage({ certificateSize: 16 })
  const empty = Buffer.from(signed.bytes)
  empty.writeUInt32LE(8, signed.imageSize)
  makePacked(root, { unpacked: true, contents: empty, size: signed.imageSize })
  const result = run([root])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
})

test('a truncated unpacked native is still refused', () => {
  const root = sandbox.temp('dsh-truncated-')
  const signed = signedPeImage()
  makePacked(root, { unpacked: true, contents: signed.bytes.subarray(0, signed.imageSize - 4), size: signed.imageSize })
  const result = run([root])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
})

test('an unsigned unpacked native of exactly the header size still installs', () => {
  const root = sandbox.temp('dsh-unsigned-')
  const native = Buffer.alloc(1024, 0x7b)
  makePacked(root, { unpacked: true, contents: native })
  const result = run([root])
  assert.equal(result.code, 0, result.out)
  assert.deepEqual(readFileSync(join(root, 'resources', 'app', ...NATIVE.split('/'))), native)
})
