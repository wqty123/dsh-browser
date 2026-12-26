// The signed-macOS packed install:
//   refusing to rebuild from an archive that cannot be verified: the archive is not usable:
//   lib/native/darwin-arm64/frame-forwarding.node: unpacked size does not match the header; ...
//
// The official macOS build signs the modules in app.asar.unpacked AFTER the archive is packed —
// the same after-packing signing the Windows build does — but the size the header keeps is not a
// boundary of the final image (the packaging pipeline can sign before packing and again while
// packaging), so the installer anchors on Apple's verifier instead: the entry must be a Mach-O
// whose single LC_CODE_SIGNATURE segment reaches the end of the file, and `codesign --verify
// --strict` must accept every byte. These tests drive the real installer over a macOS-bundle
// fixture: a signed entry must pass validation and be extracted with its signature intact, while
// anything else that grew past the header — garbage, a truncated segment, a byte flipped inside
// it — stays refused. macOS-only: the fixture is signed by /usr/bin/codesign.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInstallerSandbox } from './helpers/installer-sandbox.mjs'
import { MAIN_BODY, manifestFor, signedMachoImage, writeAsar } from './fake-asar.mjs'

const sandbox = createInstallerSandbox()
after(() => sandbox.close())

const repo = fileURLToPath(new URL('..', import.meta.url))
const script = join(repo, 'desktop-bridge', 'install.mjs')
const NATIVE = 'lib/native/darwin-arm64/frame-forwarding.node'

/** A macOS-bundle install whose archive carries one unpacked native entry. */
function makePackedBundle(root, nativeEntry) {
  const bundle = join(root, 'DeepSeek Harness.app')
  const resources = join(bundle, 'Contents', 'Resources')
  mkdirSync(resources, { recursive: true })
  writeFileSync(join(bundle, 'Contents', 'Info.plist'), '<plist/>')
  writeAsar(join(resources, 'app.asar'), {
    'package.json': manifestFor('@deepseek-ai/dsh-desktop'),
    'lib/main.js': MAIN_BODY,
    [NATIVE]: nativeEntry,
  })
  return bundle
}

const run = args => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe', windowsHide: true, env: sandbox.env() }) }
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

const skip = process.platform !== 'darwin'

test('a signed unpacked native installs and keeps its signature bytes', { skip }, () => {
  const root = sandbox.temp('dsh-mac-signed-')
  const signed = signedMachoImage()
  const bundle = makePackedBundle(root, { unpacked: true, contents: signed.bytes, size: signed.imageSize })
  const result = run([bundle])
  assert.equal(result.code, 0, result.out)
  assert.match(result.out, /packed layout detected/)
  // The extracted module is byte-for-byte the signed file — the signature segment is part of it.
  assert.deepEqual(readFileSync(join(bundle, 'Contents', 'Resources', 'app', ...NATIVE.split('/'))), signed.bytes)
  assert.equal(existsSync(join(bundle, 'Contents', 'Resources', 'app.asar.before-bridge')), true)
  assert.equal(existsSync(join(bundle, 'Contents', 'Resources', 'app.asar')), false)
})

test('an unpacked native grown by garbage instead of a signature is refused', { skip }, () => {
  const root = sandbox.temp('dsh-mac-garbage-')
  const signed = signedMachoImage()
  const garbage = Buffer.concat([signed.bytes, Buffer.alloc(64, 0x41)])
  const bundle = makePackedBundle(root, { unpacked: true, contents: garbage, size: signed.imageSize })
  const result = run([bundle])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
  assert.equal(existsSync(join(bundle, 'Contents', 'Resources', 'app', 'lib', 'main.js')), false)
  assert.equal(existsSync(join(bundle, 'Contents', 'Resources', 'app.asar')), true)
})

test('a signature segment that does not end at the file size is refused', { skip }, () => {
  const root = sandbox.temp('dsh-mac-oversize-')
  const signed = signedMachoImage()
  // Same structure as a real signature, but the file keeps growing past the segment.
  const oversize = Buffer.concat([signed.bytes, Buffer.alloc(16, 0x5a)])
  const bundle = makePackedBundle(root, { unpacked: true, contents: oversize, size: signed.imageSize })
  const result = run([bundle])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
})

test('a truncated signature segment is refused', { skip }, () => {
  const root = sandbox.temp('dsh-mac-truncated-')
  const signed = signedMachoImage()
  const bundle = makePackedBundle(root, { unpacked: true, contents: signed.bytes.subarray(0, signed.bytes.length - 4), size: signed.imageSize })
  const result = run([bundle])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
})

test('a byte flipped inside the image is refused even though the signature segment parses', { skip }, () => {
  const root = sandbox.temp('dsh-mac-tampered-')
  const signed = signedMachoImage()
  // The structural parse still sees one segment reaching the end of the file; Apple's verifier is
  // what refuses — which is exactly why the macOS gate leans on it instead of the structure alone.
  // (The blob's own bytes are not page-hashed, so the flip goes into the image, where verification
  // covers it; on Developer ID builds the certificate chain also protects the blob.)
  const tampered = Buffer.from(signed.bytes)
  tampered[4000] ^= 0xff
  const bundle = makePackedBundle(root, { unpacked: true, contents: tampered, size: signed.imageSize })
  const result = run([bundle])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
})

test('a non-Mach-O file grown past the header is refused', { skip }, () => {
  const root = sandbox.temp('dsh-mac-notmacho-')
  const signed = signedMachoImage()
  const bundle = makePackedBundle(root, { unpacked: true, contents: Buffer.alloc(signed.imageSize + 64, 0x41), size: signed.imageSize })
  const result = run([bundle])
  assert.equal(result.code, 1)
  assert.match(result.out, /unpacked size does not match the header/)
})