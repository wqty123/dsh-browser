/**
 * Best-effort cross-process mutex for local browser-state mutations.
 *
 * The lock is deliberately small and owner-only. Liveness is proven by a heartbeat, never by
 * process-id lookup: a dead owner's pid can be reused by an unrelated process (routine on
 * Windows), which would keep an orphan lock busy forever, while a slow but live writer must
 * never have its lock broken. Every holder refreshes the lock file's mtime once per second
 * from a worker thread, so the heartbeat survives even a main thread blocked inside a long
 * synchronous mutation. A lock whose mtime ages past the stale window therefore proves its
 * owner is gone. A single breaker token prevents two recovery attempts from deleting a lock
 * that a normal writer has just acquired in between.
 * @module dsh-browser/host/shared-file-lock
 */
import { closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'

const LOCK_TIMEOUT_MS = 5_000
const LOCK_STALE_MS = 10_000
const BREAKER_STALE_MS = 60_000
const LOCK_POLL_MS = 20
const HEARTBEAT_MS = 1_000

/**
 * One lazily started worker per process refreshes the mtime of every held lock. Running off
 * the main thread is the point: a holder blocked in a slow synchronous write still proves
 * liveness, so its lock is never broken underneath it. Both the worker and its interval are
 * unref'd, so a process holding no other work exits normally.
 */
const HEARTBEAT_SCRIPT = `
  const { parentPort } = require('node:worker_threads')
  const { utimesSync } = require('node:fs')
  const paths = new Set()
  parentPort.on('message', message => {
    if (typeof message !== 'object' || message === null) return
    if (typeof message.add === 'string') paths.add(message.add)
    if (typeof message.remove === 'string') paths.delete(message.remove)
  })
  setInterval(() => {
    for (const path of paths) {
      try {
        const now = new Date()
        utimesSync(path, now, now)
      } catch { /* A released or broken lock needs no heartbeat. */ }
    }
  }, ${HEARTBEAT_MS}).unref()
`

let heartbeatWorker: Worker | undefined

function heartbeat(add: string | undefined, remove: string | undefined): void {
  try {
    if (heartbeatWorker === undefined) {
      heartbeatWorker = new Worker(HEARTBEAT_SCRIPT, { eval: true, execArgv: [] })
      heartbeatWorker.unref()
    }
    heartbeatWorker.postMessage({ ...(add === undefined ? {} : { add }), ...(remove === undefined ? {} : { remove }) })
  } catch { /* A missing heartbeat degrades to the pre-heartbeat recovery semantics; the lock itself still works. */ }
}

interface LockOwner {
  readonly pid: number
  readonly token: string
  readonly at: string
}

export interface SharedFileLock {
  readonly path: string
  release(): void
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function writeOwner(path: string, owner: LockOwner): void {
  const fd = openSync(path, 'wx', 0o600)
  let open = true
  try {
    writeFileSync(fd, JSON.stringify(owner))
    fsyncSync(fd)
    try { fchmodSync(fd, 0o600) } catch { /* Windows has no owner-only mode; creation mode is best effort. */ }
    closeSync(fd)
    open = false
  } catch (error) {
    if (open) try { closeSync(fd) } catch { /* Preserve the original write failure. */ }
    try { unlinkSync(path) } catch { /* The lock remains stale and recoverable even if cleanup fails. */ }
    throw error
  }
}

function parseOwner(text: string): LockOwner | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const owner = parsed as Partial<LockOwner>
    if (!Number.isSafeInteger(owner.pid) || owner.pid === undefined || owner.pid <= 0
      || typeof owner.token !== 'string' || owner.token === '' || typeof owner.at !== 'string') return undefined
    return { pid: owner.pid, token: owner.token, at: owner.at }
  } catch { return undefined }
}

interface FileSnapshot {
  readonly text: string
  readonly mtimeMs: number
  readonly ino: number
  readonly owner?: LockOwner
}

function readSnapshot(path: string): FileSnapshot | undefined {
  try {
    const text = readFileSync(path, 'utf8')
    const stat = statSync(path)
    const owner = parseOwner(text)
    return { text, mtimeMs: stat.mtimeMs, ino: stat.ino, ...owner === undefined ? {} : { owner } }
  } catch { return undefined }
}

function removeOwnedFile(path: string, token: string): void {
  try {
    if (readSnapshot(path)?.owner?.token === token) unlinkSync(path)
  } catch { /* Releasing must never replace the original mutation error. */ }
}

function sameSnapshot(left: FileSnapshot | undefined, right: FileSnapshot | undefined): boolean {
  return left !== undefined && right !== undefined && left.text === right.text && left.mtimeMs === right.mtimeMs && left.ino === right.ino
}

function staleSnapshot(snapshot: FileSnapshot | undefined, staleMs: number): boolean {
  if (snapshot === undefined) return false
  return Date.now() - snapshot.mtimeMs >= staleMs
}

function removeDeadBreakFile(path: string): boolean {
  const before = readSnapshot(path)
  if (!staleSnapshot(before, BREAKER_STALE_MS)) return false
  const after = readSnapshot(path)
  if (!sameSnapshot(before, after) || !staleSnapshot(after, BREAKER_STALE_MS)) return false
  const reclaimed = `${path}.${process.pid}.${randomUUID()}.reclaimed`
  try {
    renameSync(path, reclaimed)
    rmSync(reclaimed, { force: true })
    return true
  } catch { return false }
}

const BREAK_OBSERVE_POLLS = 25
const BREAK_OBSERVE_POLL_MS = 100

function breakObservedLock(lockPath: string, breaker: LockOwner, before: FileSnapshot): boolean {
  try {
    if (!staleSnapshot(before, LOCK_STALE_MS)) return false
    const after = readSnapshot(lockPath)
    if (!sameSnapshot(before, after) || !staleSnapshot(after, LOCK_STALE_MS)) return false
    unlinkSync(lockPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    return false
  } finally {
    removeOwnedFile(`${lockPath}.break`, breaker.token)
  }
}

function acquireBreaker(lockPath: string): LockOwner | undefined {
  const breaker = { pid: process.pid, token: randomUUID(), at: new Date().toISOString() }
  try {
    writeOwner(`${lockPath}.break`, breaker)
    return breaker
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    removeDeadBreakFile(`${lockPath}.break`)
    return undefined
  }
}

function observedStaticLock(lockPath: string): FileSnapshot | undefined {
  const before = readSnapshot(lockPath)
  if (before === undefined || !staleSnapshot(before, LOCK_STALE_MS)) return undefined
  return before
}

/**
 * Remove a lock whose owner has stopped heartbeating. The real proof of death is a stopped
 * heartbeat, not wall-clock age: a forward clock jump can age a live lock's mtime past the
 * stale window, but the owner's next heartbeat lands within a second. The lock is therefore
 * watched through two heartbeat intervals before deletion, counted in poll iterations rather
 * than wall time so a clock jump during the observation cannot shorten it either — a live
 * owner's snapshot always moves, a dead owner's never does. The breaker file is itself
 * exclusive, so only one process runs the observe-verify-delete sequence, and while the stale
 * lock still exists no normal writer can acquire it; this closes the race between breaking a
 * stale lock and another writer publishing a fresh one.
 */
async function breakStaleLock(lockPath: string): Promise<boolean> {
  const breaker = acquireBreaker(lockPath)
  if (breaker === undefined) return false
  const before = observedStaticLock(lockPath)
  if (before === undefined) {
    removeOwnedFile(`${lockPath}.break`, breaker.token)
    return false
  }
  for (let poll = 0; poll < BREAK_OBSERVE_POLLS; poll += 1) {
    await delay(BREAK_OBSERVE_POLL_MS)
    const after = readSnapshot(lockPath)
    if (after === undefined) break
    if (!sameSnapshot(before, after)) {
      removeOwnedFile(`${lockPath}.break`, breaker.token)
      return false
    }
  }
  return breakObservedLock(lockPath, breaker, before)
}

/** Synchronous variant of the stale-lock break for the append-only stores' blocking lock. */
function breakStaleLockSync(lockPath: string): boolean {
  const breaker = acquireBreaker(lockPath)
  if (breaker === undefined) return false
  const before = observedStaticLock(lockPath)
  if (before === undefined) {
    removeOwnedFile(`${lockPath}.break`, breaker.token)
    return false
  }
  for (let poll = 0; poll < BREAK_OBSERVE_POLLS; poll += 1) {
    waitSync(BREAK_OBSERVE_POLL_MS)
    const after = readSnapshot(lockPath)
    if (after === undefined) break
    if (!sameSnapshot(before, after)) {
      removeOwnedFile(`${lockPath}.break`, breaker.token)
      return false
    }
  }
  return breakObservedLock(lockPath, breaker, before)
}

/** Acquire a local-state mutation lock, or fail rather than risk a silent lost update. */
export async function acquireSharedFileLock(file: string, timeoutMs = LOCK_TIMEOUT_MS): Promise<SharedFileLock> {
  const lockPath = `${file}.lock`
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  const owner = { pid: process.pid, token: randomUUID(), at: new Date().toISOString() }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      writeOwner(lockPath, owner)
      heartbeat(lockPath, undefined)
      return {
        path: lockPath,
        release() {
          heartbeat(undefined, lockPath)
          removeOwnedFile(lockPath, owner.token)
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (Date.now() >= deadline) throw new Error('shared browser state is busy in another process; retry the operation')
    if (staleSnapshot(readSnapshot(lockPath), LOCK_STALE_MS) && await breakStaleLock(lockPath)) continue
    await delay(LOCK_POLL_MS)
  }
}

/** Run one local-state mutation under the cross-process write lock. */
export async function withSharedFileLock<T>(file: string, operation: () => T | Promise<T>): Promise<T> {
  const lock = await acquireSharedFileLock(file)
  try {
    return await operation()
  } finally {
    lock.release()
  }
}

function waitSync(ms: number): void {
  const cell = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(cell, 0, 0, ms)
}

/**
 * Synchronous variant for append-only local stores whose public mutation methods predate async locking.
 * The uncontended path is a single exclusive file creation; only competing local instances ever wait.
 */
export function acquireSharedFileLockSync(file: string, timeoutMs = LOCK_TIMEOUT_MS): SharedFileLock {
  const lockPath = `${file}.lock`
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  const owner = { pid: process.pid, token: randomUUID(), at: new Date().toISOString() }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      writeOwner(lockPath, owner)
      heartbeat(lockPath, undefined)
      return {
        path: lockPath,
        release() {
          heartbeat(undefined, lockPath)
          removeOwnedFile(lockPath, owner.token)
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (Date.now() >= deadline) throw new Error('shared browser state is busy in another process; retry the operation')
    if (staleSnapshot(readSnapshot(lockPath), LOCK_STALE_MS) && breakStaleLockSync(lockPath)) continue
    waitSync(LOCK_POLL_MS)
  }
}

/** Run one synchronous local-store mutation under the cross-process write lock. */
export function withSharedFileLockSync<T>(file: string, operation: () => T): T {
  const lock = acquireSharedFileLockSync(file)
  try {
    return operation()
  } finally {
    lock.release()
  }
}
