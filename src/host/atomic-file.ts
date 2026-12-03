/**
 * Atomic replacement for small local state documents.
 *
 * `writeFileSync(target, …)` truncates and rewrites in place, so a crash, a full disk or an
 * antivirus lock in the middle leaves half a JSON document. The rename is the commit point:
 * a reader sees either the old document or the new one, never a partial one. It stays in the
 * same directory so the rename is atomic on Windows as well as POSIX.
 *
 * The temporary uses a unique suffix, so two writers cannot rename each other's half-written
 * file into place.
 * @module dsh-browser/host/atomic-file
 */
import { renameSync, rmSync, writeFileSync } from 'node:fs'

/** Replace `file` with the complete `contents` in one commit step. */
export function writeFileAtomic(file: string, contents: string): void {
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    writeFileSync(temporary, contents)
    renameSync(temporary, file)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* the temp is already the least of it */ }
    throw error
  }
}
