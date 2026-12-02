import { RUNTIME_STATUS_ROUTE, RUNTIME_PROVISION_ROUTE } from '../../assets/browser-policy.mjs'
/**
 * The readiness endpoints the settings panel reads.
 *
 * The host authenticates both routes with its signed browser-session cookie. The read returns
 * readiness, while a POST starts runtime preparation and also passes the settings write-origin
 * checks.
 *
 * Both answer with the whole report rather than a delta: the panel replaces what it shows with what
 * it is told, so a stale poll can never leave a wrong state on screen.
 * @module dsh-browser/browser-electron/runtime-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ProvisionSnapshot } from './electron-provision.ts'
import { isDirectLoopback } from '../host/authenticated-route.ts'
import { replyJson } from '../host/json-reply.ts'
import { sameOrigin } from '../host/origin-admission.ts'
import type { RuntimeStatusReport } from './runtime-status.ts'

/** Where the panel reads readiness. */
export { RUNTIME_STATUS_ROUTE }

/**
 * Where the panel asks for the bundled runtime.
 *
 * Non-blocking by design: it starts (or joins) the one background attempt and answers immediately
 * with the state that attempt is in, which is `preparing`. A request that waited for the download
 * would time out in the browser long before a slow network finished, and would hold a connection
 * open for something the panel can poll instead.
 */
export { RUNTIME_PROVISION_ROUTE }

/** What both handlers need. */
export interface RuntimeRouteDeps {
  /** The current report; a cheap read, never a spawn. */
  readonly report: () => RuntimeStatusReport | Promise<RuntimeStatusReport>
  /**
   * Start (or join) a provision and return the state it is in now.
   *
   * Must not throw: a failure belongs in the report as a 200 with a `failed` state, because a user
   * looking at a panel needs to read the reason, not an HTTP status.
   */
  readonly provision: () => ProvisionSnapshot
}

/**
 * Read readiness: `{ ok, runtime }`.
 * @param request - the incoming request.
 * @param response - the response to write.
 * @param deps - the readers.
 */
export async function handleRuntimeStatus(
  request: IncomingMessage,
  response: ServerResponse,
  deps: RuntimeRouteDeps,
): Promise<void> {
  if (request.method !== 'GET') {
    replyJson(response, 405, { error: 'method-not-allowed' })
    return
  }
  if (!sameOrigin(request)) {
    replyJson(response, 403, { error: 'not-same-origin' })
    return
  }
  replyJson(response, 200, { ok: true, runtime: await deps.report() })
}

/**
 * Refresh a preferred extension carrier's live status without holding the request.
 *
 * A status refresh connects to the extension's native relay — a stale relay after a suspended
 * worker or a dead host can hold a pipe connect for several seconds — and this route's contract is
 * "a cheap read". Waiting on it made the readiness panel sit at "Checking…" for ~10 s exactly when
 * the carrier was least healthy. The returned promise lets the caller flag the refresh in the
 * report so the panel polls while it runs instead of reading a stale answer forever.
 * @param carrier - the adopted carrier when it is the preferred (extension) one.
 * @returns the refresh's promise, so an in-flight read can report that newer state is coming.
 */
export function kickStatusRefresh(carrier: { refreshStatus(): Promise<void> } | undefined): Promise<void> | undefined {
  return carrier?.refreshStatus().catch(() => {})
}

/**
 * Smallest gap between carrier refresh kicks. A dead relay fails each refresh after several
 * seconds; without a gap an open panel's poll would chain a pipe-connect attempt into the next
 * poll forever, and the pending flag would keep the panel polling at 2 s intervals until closed.
 */
export const CARRIER_REFRESH_MIN_INTERVAL_MS = 30_000

/**
 * Start (or join) a provision, then answer with the state it is in.
 *
 * Always 200 once admitted, whatever happened: the state carries `failed` with its reason, and a
 * panel that had to distinguish 4xx from 5xx to say "the download failed" would show a network
 * error where the user needs the sentence explaining it.
 * @param request - the incoming request.
 * @param response - the response to write.
 * @param deps - the readers.
 */
export async function handleRuntimeProvision(
  request: IncomingMessage,
  response: ServerResponse,
  deps: RuntimeRouteDeps,
): Promise<void> {
  if (request.method !== 'POST') {
    replyJson(response, 405, { error: 'method-not-allowed' })
    return
  }
  // `true`: starting a download is a write, and is admitted the way a settings write is.
  if (!sameOrigin(request, true)) {
    replyJson(response, 403, { error: 'not-same-origin' })
    return
  }
  if (!isDirectLoopback(request)) {
    replyJson(response, 403, { error: 'local-request-required' })
    return
  }
  let snapshot: ProvisionSnapshot
  try {
    snapshot = deps.provision()
  } catch (error) {
    // `provision` is documented not to throw; if a caller breaks that contract the panel still gets
    // an answer it can render, rather than a dropped connection it cannot tell from a hang.
    replyJson(response, 200, {
      ok: true,
      runtime: await deps.report(),
      provisionError: String(error),
    })
    return
  }
  replyJson(response, 200, { ok: true, runtime: await deps.report(), provision: snapshot })
}
