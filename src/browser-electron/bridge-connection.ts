import { LOOPBACK_IPV4 } from '../../assets/browser-policy.mjs'
import { readFileSync } from 'node:fs'
/**
 * Transport for the desktop shell's browser bridge: one long-lived connection to a
 * loopback TCP service.
 *
 * WHY THIS IS ITS OWN MODULE
 * The bridge used to be reached with a fresh connection per request, which measured
 * at ~25ms per call (TCP handshake + token exchange) against ~0.2ms when the socket
 * is reused. A single browser action issues several CDP commands, so that cost was
 * multiplied on every tool call — the difference between a snappy agent and a
 * visibly sluggish one. Reuse is therefore a property of the transport, and keeping
 * it here means the view host above does not have to think about sockets at all.
 *
 * PROTOCOL
 * The first line on a connection carries the token; the service marks the socket
 * authenticated and ignores that line as a command. Requests and answers are then
 * newline-delimited JSON, one answer per request, in order.
 *
 * @module dsh-browser/browser-electron/bridge-connection
 */

import { connect, type Socket } from 'node:net'
import { performance } from 'node:perf_hooks'
import type { BrowserSessionWireId, BrowserTabWireId } from '../browser/handles.ts'
import { bridgePackageError } from '../bridge-compatibility.ts'

export type BridgeRequest =
  | { readonly op: 'version' }
  | { readonly op: 'list'; readonly handle?: BrowserSessionWireId }
  | { readonly op: 'collapseSidebar' | 'releaseSession'; readonly handle: BrowserSessionWireId; readonly closePages?: boolean }
  | { readonly op: 'ensureSidebar'; readonly handle: BrowserTabWireId; readonly deadline: number; readonly transactionId: string; readonly url?: string; readonly attachOnly?: boolean }
  | { readonly op: 'cancelSidebar'; readonly handle: BrowserTabWireId; readonly transactionId: string }
  | { readonly op: 'adoptPage' | 'closePage' | 'showTab' | 'releaseTab'; readonly handle: BrowserTabWireId }
  | { readonly op: 'download'; readonly handle: BrowserTabWireId; readonly url: string; readonly savePath: string }
  | { readonly op: 'cdp'; readonly handle: BrowserTabWireId; readonly method: string; readonly params?: Record<string, unknown>; readonly deadline?: number }

/** Where the shell publishes its bridge endpoint. */
export interface BridgeEndpoint {
  readonly port: number
  readonly token: string
  readonly pid: number
  readonly updatedAt?: string
}

/** One queued request, waiting for its answer. */
interface PendingCall {
  readonly resolve: (answer: Record<string, unknown>) => void
  readonly reject: (error: Error) => void
}

/**
 * Safety cap on one un-answered reply line. CDP answers from the sidebar (a screenshot's
 * base64 is the big one) cross this socket, so the cap is generous; what it exists for is a
 * peer that never sends a newline — `this.buffer += chunk` grew without bound, unlike the
 * same buffer in remote-host.ts, which caps at 512 MiB.
 */
const MAX_BUFFER_BYTES = 128 * 1024 * 1024

/**
 * Field this client adds to every request so the shell can echo it back and never relies on
 * byte order to pair an answer with its request. Loosely named, and additive on purpose: a
 * bridge that does not know it simply ignores it (the current shipped shell does), and the
 * client then falls back to arrival order, which is what the protocol guaranteed before.
 */
const REQUEST_ID_FIELD = 'bridgeRequestId'

/**
 * How long the published endpoint may go un-refreshed before its shell is presumed gone.
 *
 * A live shell rewrites the file every fifteen seconds (its keep-alive), so four missed refreshes
 * is not a slow shell — it is a shell that exited and left its last write behind. The distinction
 * matters because the file is the ONLY thing that says where the bridge is: a tombstone names a
 * port nobody owns, and a client that trusts it dials that port for the rest of its life.
 */
const ENDPOINT_TTL_MS = 60_000

/**
 * The same window, for the readiness report.
 *
 * Exported rather than re-stated: "the shell is gone" must mean one thing in this plugin. A second
 * copy of the number would drift, and the drift would show up as a panel that says ready while every
 * call times out — the exact failure this constant exists to prevent.
 */
export const ENDPOINT_STALE_AFTER_MS = ENDPOINT_TTL_MS

/**
 * A reusable connection to the bridge.
 *
 * Requests may be in flight CONCURRENTLY, so answers are correlated by id rather than by
 * position: `call()` stamps a unique {@link REQUEST_ID_FIELD} on the request and `onData()`
 * resolves the entry that carries the echoed id. A bridge that does not echo it is still
 * supported — its answer is handed to the oldest outstanding request, which is the
 * arrival-order rule the protocol states. Once such an answer has been seen, the connection
 * stops keeping two requests in flight (a second one re-dials), so position can never be the
 * only thing distinguishing two callers' answers. An answer that matches nothing is never
 * handed to whichever request happens to be first: the socket is dropped instead.
 *
 * A broken socket is discarded so the next call dials again — a dead connection must never
 * become a dead plugin.
 */
export class BridgeConnection {
  private socket: Socket | undefined
  private chunks: Buffer[] = []
  private bufferedBytes = 0
  /** Outstanding requests by id. */
  private readonly pending = new Map<number, PendingCall>()
  /** Ids of the requests sent on the current socket, oldest first. */
  private readonly queue: number[] = []
  private nextId = 1
  /** True once this connection may only have one request in flight at a time. */
  private serialisable = false
  /** True once the bridge has proven that it echoes request ids, so one expired request can be forgotten safely. */
  private correlated = false
  /** True once the shell behind this connection has been reported gone. */
  private lostNotified = false
  private endpoint: BridgeEndpoint
  private readonly endpointPath?: string
  private readonly onLost?: () => void
  constructor(
    endpoint: BridgeEndpoint,
    endpointPath?: string,
    onLost?: () => void,
  ) {
    this.endpoint = endpoint
    this.endpointPath = endpointPath
    this.onLost = onLost
  }

  /**
   * Re-read the published endpoint, and adopt it if the shell has moved.
   *
   * The bridge binds an ephemeral port and picks a NEW one whenever its server is recreated. The
   * endpoint file is rewritten every fifteen seconds, but a host that adopted the old one keeps
   * dialling a dead port forever: measured here as `connect ECONNREFUSED 127.0.0.1:52276` while
   * the live bridge sat on 52411. Discarding the socket is not enough — the comment below says a
   * dead connection must never become a dead plugin, and a stale PORT makes exactly that happen.
   *
   * Cheap and safe: one small file read per call, no socket work.
   *
   * @returns true when a different endpoint was adopted.
   */
  private refreshEndpoint(): boolean {
    if (this.endpointPath === undefined) return false
    try {
      const raw = JSON.parse(readFileSync(this.endpointPath, 'utf8')) as Partial<BridgeEndpoint>
      if (typeof raw.port !== 'number' || typeof raw.token !== 'string') return false
      // A shell that exited stops refreshing the file, and what it left names a port nobody owns.
      // Trusting it is how a host ends up dialling a dead port for the rest of the process's life
      // — reported as "the browser stopped working and only restarting DSH brought it back".
      if (endpointExpired(raw.updatedAt)) {
        this.notifyLost()
        return false
      }
      if (raw.port === this.endpoint.port && raw.token === this.endpoint.token) return false
      this.endpoint = {
        port: raw.port,
        token: raw.token,
        pid: typeof raw.pid === 'number' ? raw.pid : this.endpoint.pid,
      }
      // The old socket belongs to the old port.
      this.reset(new Error('dsh-builtin-browser: the bridge moved; reconnecting to the new port'))
      return true
    } catch {
      return false
    }
  }

  /** Report once that the shell is gone, so the surface can fall back instead of dialling it. */
  private notifyLost(): void {
    if (this.lostNotified) return
    this.lostNotified = true
    try {
      this.onLost?.()
    } catch {
      // A listener must never break the transport: the caller's error is the one that matters.
    }
  }

  /**
   * Send one request, reusing the socket if it is still healthy.
   *
   * Requests may overlap: the request is written as soon as it is queued, so two concurrent
   * callers have two requests in flight. Each carries a unique {@link REQUEST_ID_FIELD}, and
   * `onData()` resolves the entry that carries the echoed id — which is what makes
   * correlation independent of arrival order. A bridge that does not echo the field (the
   * shipped shell today) still works by arrival order; see {@link onData}.
   * @param request - the request body (the token and the request id are added here).
   * @param timeoutMs - how long to wait for the answer before dropping the socket.
   * @returns the bridge's answer.
   */
  async call(request: BridgeRequest, timeoutMs = 20_000): Promise<Record<string, unknown>> {
    this.refreshEndpoint()
    if (this.lostNotified) {
      throw new Error(
        'dsh-builtin-browser: the desktop shell that backed this browser has exited '
        + '(its published endpoint stopped being refreshed)',
      )
    }
    const hadSocket = this.socket !== undefined
    const attemptedEndpoint = this.endpoint
    const startedAt = performance.now()
    try {
      return await this.sendOnce(request, timeoutMs)
    } catch (error) {
      // Idempotent read-only probes can safely retry once when a reused socket dropped
      // or the bridge moved to a new ephemeral port mid-flight.
      if (!isIdempotentRead(request) || this.lostNotified || !isTransientSocketFailure(error)) {
        throw error
      }
      this.refreshEndpoint()
      const rotated = this.endpoint !== attemptedEndpoint
      if (this.lostNotified || (!rotated && !hadSocket)) throw error
      const remainingMs = timeoutMs - (performance.now() - startedAt)
      if (remainingMs <= 0) throw error
      return await this.sendOnce(request, remainingMs)
    }
  }

  /** Send one attempt on the current socket without automatic retry. */
  private async sendOnce(request: BridgeRequest, timeoutMs: number): Promise<Record<string, unknown>> {
    // One re-dial, and only for the case this exists for: a socket that has already carried
    // an id-less answer cannot have a second request in flight, because two outstanding
    // requests would be matched by position — the swap this correlation prevents. It is a
    // straight-line re-dial rather than a retry loop: an earlier revision re-entered call()
    // from inside its own promise executor, which left an orphaned pending entry behind and,
    // when the condition could not clear, spun until the process ran out of heap.
    let socket = this.ensureSocket()
    if (this.serialisable && this.queue.length > 0) {
      this.reset(new Error('dsh-builtin-browser: bridge connection reopened so replies stay attributable'))
      socket = this.ensureSocket()
    }
    const id = this.nextId++
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(id, {
        resolve: answer => { clearTimeout(timer); resolve(answer) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
      this.queue.push(id)
      const timer = setTimeout(() => {
        const error = new Error(`dsh-builtin-browser: bridge timed out after ${timeoutMs}ms`)
        // An unanswered request desynchronises the stream for an id-less bridge, so that
        // transport must be rebuilt. Once the bridge has echoed request ids, the timeout is
        // local to this request: forgetting it is enough, and dropping the shared socket would
        // fail unrelated operations that are still inside their own deadlines.
        if (this.socket === socket && !this.correlated) this.reset(error)
        else this.forget(id)
        // reset() already rejected this entry through its wrapper when it ran, so this is
        // either the only rejection or a no-op that guarantees the caller settles.
        reject(error)
      }, timeoutMs)
      try {
        // The id is added LAST so a request body can never shadow it, and the token is
        // added here rather than by the caller.
        socket.write(JSON.stringify({ token: this.endpoint.token, ...request, [REQUEST_ID_FIELD]: id }) + '\n')
      } catch (error) {
        clearTimeout(timer)
        this.forget(id)
        const failure = error instanceof Error ? error : new Error(String(error))
        if (this.socket === socket) this.reset(failure)
        reject(failure)
      }
    })
  }

  /** Close the socket and fail anything still waiting on it. */
  close(): void {
    this.reset(new Error('dsh-builtin-browser: bridge closed'))
  }

  /** The live socket, connecting and authenticating it on first use. */
  private ensureSocket(): Socket {
    if (this.socket !== undefined) return this.socket
    const socket = connect({ host: LOOPBACK_IPV4, port: this.endpoint.port })
    socket.on('data', chunk => this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')))
    // Both handlers pass the socket they belong to, so a late event from a socket that was
    // already replaced cannot tear down its successor: 'close' still fires for a socket that
    // was removed mid-recycle, and acting on it there would kill a perfectly good connection.
    socket.on('error', error => this.socketFailed(socket, error))
    socket.on('close', () => this.socketFailed(socket, new Error('dsh-builtin-browser: bridge connection closed')))
    this.chunks = []
    this.bufferedBytes = 0
    this.socket = socket
    socket.write(JSON.stringify({ token: this.endpoint.token }) + '\n')
    return socket
  }

  /** Tear the connection down for an event raised by `source`, unless it is already gone. */
  private socketFailed(source: Socket, error: Error): void {
    if (this.socket !== source) return
    this.reset(error)
  }

  /** Resolve queued requests by id, or in order when the bridge does not echo one. */
  private onData(chunk: Buffer): void {
    if (chunk.length === 0) return
    // A peer that never sends a newline must not grow this buffer without bound. Failing
    // the connection is the honest outcome: the caller gets an error naming the cap, while
    // the next call dials a fresh socket.
    if (this.bufferedBytes + chunk.length > MAX_BUFFER_BYTES) {
      this.chunks = []
      this.bufferedBytes = 0
      this.reset(new Error(`dsh-builtin-browser: bridge reply exceeded ${String(MAX_BUFFER_BYTES)} bytes`))
      return
    }
    const lines: string[] = []
    let start = 0
    let newline = chunk.indexOf(0x0a, start)
    while (newline !== -1) {
      const tail = chunk.subarray(start, newline)
      if (this.chunks.length === 0) {
        lines.push(tail.toString('utf8').trim())
      } else {
        this.chunks.push(tail)
        lines.push(Buffer.concat(this.chunks, this.bufferedBytes + tail.length).toString('utf8').trim())
        this.chunks = []
        this.bufferedBytes = 0
      }
      start = newline + 1
      newline = chunk.indexOf(0x0a, start)
    }
    if (start < chunk.length) {
      const rest = start === 0 ? chunk : chunk.subarray(start)
      this.chunks.push(rest)
      this.bufferedBytes += rest.length
    }
    for (const line of lines) {
      if (line === '') continue
      const echoed = echoOf(line)
      if (echoed !== undefined) this.correlated = true
      const id = echoed ?? this.queue[0]
      if (id === undefined) {
        // Nothing is waiting for this answer: the peer is answering something this socket
        // never asked (or answered twice). Drop the socket rather than trust the stream.
        this.reset(new Error('dsh-builtin-browser: bridge answered with no request outstanding'))
        return
      }
      const index = this.queue.indexOf(id)
      if (index !== -1) this.queue.splice(index, 1)
      const entry = this.pending.get(id)
      if (entry === undefined) continue
      this.pending.delete(id)
      // Id-less bridges pair by order, so a reply for the WRONG request cannot be told apart
      // from the right one. Remember that this bridge does not echo ids, and serialise every
      // later call so the ambiguity cannot arise again.
      if (echoed === undefined) {
        this.serialisable = true
      }
      try {
        const answer = JSON.parse(line) as Record<string, unknown>
        const packageError = bridgePackageError(answer)
        if (packageError !== undefined) {
          entry.reject(packageError)
          continue
        }
        // A rejected token means the shell restarted with a new one, so this socket
        // can never succeed again: answer (the caller needs the error) and drop it,
        // so the next call dials afresh instead of retrying a doomed credential.
        if (answer.ok === false && answer.error === 'bad token') {
          entry.resolve(answer)
          this.reset(new Error('dsh-builtin-browser: the bridge rejected our token'))
          continue
        }
        entry.resolve(answer)
      } catch (error) {
        entry.reject(new Error(`dsh-builtin-browser: malformed bridge answer (${String(error)})`))
      }
    }
  }

  /** Forget one request (its answer can no longer be matched). */
  private forget(id: number): void {
    this.pending.delete(id)
    const index = this.queue.indexOf(id)
    if (index !== -1) this.queue.splice(index, 1)
  }

  /** Tear the socket down, failing pending work. */
  private reset(error: Error): void {
    if (this.socket !== undefined) {
      const socket = this.socket
      this.socket = undefined
      socket.removeAllListeners()
      socket.destroy()
    }
    this.chunks = []
    this.bufferedBytes = 0
    this.queue.length = 0
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const entry of pending) entry.reject(error)
  }
}

/**
 * Whether a published endpoint has gone un-refreshed long enough to be a tombstone.
 *
 * A missing or unparseable stamp is NOT expired: an older bridge that never wrote one must keep
 * working, and guessing "stale" from absence would break every shell that predates the field.
 * @param updatedAt - the file's own refresh stamp, when it carries one.
 */
function endpointExpired(updatedAt: unknown): boolean {
  if (typeof updatedAt !== 'string') return false
  const at = Date.parse(updatedAt)
  if (!Number.isFinite(at)) return false
  return Date.now() - at > ENDPOINT_TTL_MS
}

/** The request id a raw answer line echoes back, when it carries one. */
function echoOf(line: string): number | undefined {
  try {
    const answer = JSON.parse(line) as Record<string, unknown>
    const value = answer[REQUEST_ID_FIELD]
    return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
  } catch {
    // A malformed line cannot be matched by id; the caller consumes it in order and
    // reports the parse failure itself.
    return undefined
  }
}

/** Whether a request is side-effect-free and safe to replay once after a transport drop. */
function isIdempotentRead(request: BridgeRequest): boolean {
  return request.op === 'version' || request.op === 'list'
}

/** Whether an error reflects a dropped or rotated transport rather than a timeout or protocol error. */
function isTransientSocketFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNREFUSED') return true
  return /bridge connection closed|the bridge moved/u.test(error.message)
}
