// Fixtures for the two readers that must agree on what a DSH Desktop install is.
//
// A *shape* fixture is not enough any more (issue #40): `resources/app/lib/main.js` exists in every
// Electron app, and the archive is what Electron loads when both are present. So these helpers build
// the three things the tests need — a real (minimal) asar, an unpacked tree, and the same tree
// claiming somebody else's package name — and the tests compare bytes before and after.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Write a minimal but structurally valid asar archive.
 *
 * Layout the readers parse: an 8-byte outer pickle whose second u32 is the header-pickle size, the
 * header pickle (u32 JSON length, then JSON), then the file contents. Only single-file entries are
 * needed here; nested paths are folded into the tree. A `{ unpacked: true, contents }` value writes
 * the real file beside the archive under `<archive>.unpacked` and only records it in the header,
 * the way the official Windows build ships its native modules.
 * @param archivePath - where to write the archive.
 * @param files - map of slash-separated path to string or Buffer contents, or a
 *   `{ unpacked: true, contents }` entry.
 */
export function writeAsar(archivePath, files) {
  const tree = { files: {} }
  let content = Buffer.alloc(0)
  for (const [path, value] of Object.entries(files)) {
    const unpacked = value !== null && typeof value === 'object' && value.unpacked === true
    const bytes = unpacked
      ? (Buffer.isBuffer(value.contents) ? value.contents : Buffer.from(String(value.contents), 'utf8'))
      : (Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8'))
    let node = tree
    const parts = path.split('/')
    for (const part of parts.slice(0, -1)) {
      node.files[part] ??= { files: {} }
      node = node.files[part]
    }
    if (unpacked) {
      // `size` lets a fixture record a different size than the bytes on disk — a signed module's
      // header keeps the pre-signing (unsigned image) size while the file carries the signature.
      node.files[parts.at(-1)] = { size: value.size ?? bytes.length, offset: '0', unpacked: true }
      const source = join(`${archivePath}.unpacked`, ...parts)
      mkdirSync(dirname(source), { recursive: true })
      writeFileSync(source, bytes)
      continue
    }
    node.files[parts.at(-1)] = { size: bytes.length, offset: String(content.length) }
    content = Buffer.concat([content, bytes])
  }
  const json = Buffer.from(JSON.stringify(tree), 'utf8')
  const headerPickle = Buffer.alloc(8 + json.length)
  headerPickle.writeUInt32LE(4 + json.length, 0)
  headerPickle.writeUInt32LE(json.length, 4)
  json.copy(headerPickle, 8)
  const outer = Buffer.alloc(8)
  outer.writeUInt32LE(headerPickle.length, 0)
  outer.writeUInt32LE(headerPickle.length, 4)
  mkdirSync(dirname(archivePath), { recursive: true })
  writeFileSync(archivePath, Buffer.concat([outer, headerPickle, content]))
}

/**
 * A minimal PE32+ image with an Authenticode certificate table appended — the shape a signed
 * Windows `.node`/`.exe` has: the security directory (data directory 4) declares that the bytes
 * after the unsigned image are exactly one WIN_CERTIFICATE table.
 * @param options - unsigned image length and the certificate table's length (8-aligned).
 * @returns `{ bytes, imageSize }` — the signed file, and the size the asar header records.
 */
export function signedPeImage({ imageSize = 512, certificateSize = 24 } = {}) {
  if (imageSize < 0x98 + 0xf0 || certificateSize < 8 || certificateSize % 8 !== 0) {
    throw new Error('signed PE fixture needs imageSize >= 632 and an 8-aligned certificateSize >= 8')
  }
  const bytes = Buffer.alloc(imageSize + certificateSize)
  bytes.writeUInt16LE(0x5a4d, 0)
  bytes.writeUInt32LE(0x80, 0x3c)
  bytes.writeUInt32LE(0x4550, 0x80)
  bytes.writeUInt16LE(0xf0, 0x80 + 20)
  bytes.writeUInt16LE(0x20b, 0x98)
  bytes.writeUInt32LE(16, 0x98 + 108)
  bytes.writeUInt32LE(imageSize, 0x98 + 112 + 4 * 8)
  bytes.writeUInt32LE(certificateSize, 0x98 + 112 + 4 * 8 + 4)
  bytes.writeUInt32LE(certificateSize, imageSize)
  bytes.writeUInt16LE(0x0200, imageSize + 4)
  bytes.writeUInt16LE(0x0002, imageSize + 6)
  bytes.fill(0xa5, imageSize + 8)
  return { bytes, imageSize }
}

/** The shell entry body used by every fixture: parseable, with the trailing `export {};` the installer inserts before. */
export const MAIN_BODY = [
  '// a stand-in for the shell entry point',
  'const app = { whenReady: () => Promise.resolve() };',
  'app.whenReady().then(() => console.log("shell up"));',
  '',
  'export {};',
  '',
].join('\n')

/** A manifest that identifies the app, so a test can say "this is DSH" or "this is not". */
export function manifestFor(name, version = '0.2.1-rc.5') {
  return JSON.stringify({ name, version, main: 'lib/main.js' }, null, 2)
}

/**
 * An unpacked install tree.
 * @param options - package `name` and whether to include the shell entry.
 * @returns the install root.
 */
export function makeUnpackedInstall({ name = '@deepseek-ai/dsh-desktop', withMain = true, manifest = true, fixtureRoot = tmpdir() } = {}) {
  const root = mkdtempSync(join(fixtureRoot, 'dsh-install-'))
  const lib = join(root, 'resources', 'app', 'lib')
  mkdirSync(lib, { recursive: true })
  if (withMain) writeFileSync(join(lib, 'main.js'), MAIN_BODY)
  if (manifest) writeFileSync(join(root, 'resources', 'app', 'package.json'), manifestFor(name))
  return root
}

/**
 * A packed install tree: `resources/app.asar` plus nothing else, which is what the official Windows
 * build looks like.
 * @param options - package `name` put inside the archive, and whether to include the shell entry.
 * @returns the install root.
 */
export function makePackedInstall({ name = '@deepseek-ai/dsh-desktop', withMain = true, fixtureRoot = tmpdir() } = {}) {
  const root = mkdtempSync(join(fixtureRoot, 'dsh-install-packed-'))
  const files = { 'package.json': manifestFor(name) }
  if (withMain) files['lib/main.js'] = MAIN_BODY
  writeAsar(join(root, 'resources', 'app.asar'), files)
  return root
}

/**
 * A minimal arm64 Mach-O that Apple's codesign will sign — the macOS counterpart of `signedPeImage`.
 *
 * The official macOS build signs the natives in `app.asar.unpacked` after packing as well, so the
 * header keeps the pre-signing size while the file on disk carries an appended LC_CODE_SIGNATURE
 * segment. `codesign` refuses images that are not structurally real, so the fixture is a genuine
 * (if minimal) arm64 dylib — header, __TEXT and __LINKEDIT segments, page-padded — signed ad-hoc
 * in place and read back.
 * @returns `{ bytes, imageSize }` — the signed file, and the size the asar header records.
 */
export function signedMachoImage() {
  const header = Buffer.alloc(32)
  header.writeUInt32LE(0xfeedfacf, 0) // MH_MAGIC_64
  header.writeUInt32LE(0x0100000c, 4) // CPU_TYPE_ARM64
  header.writeUInt32LE(0, 8) // CPU_SUBTYPE_ARM64_ALL
  header.writeUInt32LE(6, 12) // MH_DYLIB
  header.writeUInt32LE(2, 16) // ncmds
  header.writeUInt32LE(144, 20) // sizeofcmds — two 72-byte segment commands
  // codesign's strict validation wants real segment geometry, so each segment is one page at a
  // distinct file offset — the smallest layout it signs without complaint. The field layout is the
  // one the toolchain emits: protections at 56/60, nsects and flags at 64/68, no sections.
  const segment = (name, vmaddr, fileoff, maxprot, minprot) => {
    const command = Buffer.alloc(72)
    command.writeUInt32LE(0x19, 0) // LC_SEGMENT_64
    command.writeUInt32LE(72, 4) // cmdsize
    Buffer.from(name.padEnd(16, '\0'), 'ascii').copy(command, 8)
    command.writeBigUInt64LE(BigInt(vmaddr), 24) // vmaddr
    command.writeBigUInt64LE(0x1000n, 32) // vmsize
    command.writeBigUInt64LE(BigInt(fileoff), 40) // fileoff
    command.writeBigUInt64LE(0x1000n, 48) // filesize
    command.writeUInt32LE(maxprot, 56) // maxprot
    command.writeUInt32LE(minprot, 60) // minprot
    return command // nsects and flags stay zero
  }
  const unsigned = Buffer.alloc(0x2000)
  unsigned.set(header, 0)
  unsigned.set(segment('__TEXT', 0x1000, 0, 7, 5), 32)
  unsigned.set(segment('__LINKEDIT', 0x2000, 0x1000, 3, 1), 104)
  unsigned.fill(0xc3, 176) // code filler; codesign only needs a real segment layout
  const dir = mkdtempSync(join(tmpdir(), 'dsh-macho-fixture-'))
  const path = join(dir, 'fixture.node')
  writeFileSync(path, unsigned)
  execFileSync('/usr/bin/codesign', ['-s', '-', '--force', path], { stdio: 'pipe', windowsHide: true })
  const bytes = readFileSync(path)
  return { bytes, imageSize: unsigned.length }
}
