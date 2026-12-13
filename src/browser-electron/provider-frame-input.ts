/** Trusted-input helpers for OOPIF targets. */
import type { BrowserExecuteResult, BrowserSessionId } from '../browser/types.ts'
import { BrowserError } from '../browser/types.ts'
import { PROVIDER_TIMEOUTS, withTimeout, type ElectronViewHandle, type Session, type Tab, type CdpMouseParams } from './provider-core.ts'

export interface FrameInputHost {
  session(session: BrowserSessionId): Session
  present(s: Session, signal?: AbortSignal): Promise<ElectronViewHandle>
  markAgentInput(handle: ElectronViewHandle, kind: 'mouse' | 'key', signal?: AbortSignal): Promise<void>
  frameOwnerGeometry(tab: Tab, targetId: string): Promise<{
    readonly ownerTargetId?: string
    readonly backendNodeId: number
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }>
  sendFrameCommand(tab: Tab, targetId: string, method: string, params?: Record<string, unknown>, options?: import('./provider-types.ts').CommandOptions): Promise<Record<string, unknown>>
}

/** Move the trusted pointer without pressing; Chromium routes the hover into OOPIFs itself. */
export async function trustedMouseHover(
  host: FrameInputHost,
  session: BrowserSessionId,
  request: { readonly x: number; readonly y: number },
  signal?: AbortSignal,
): Promise<BrowserExecuteResult> {
  const x = Number(request.x)
  const y = Number(request.y)
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
    throw new BrowserError('browser: hover coordinates must be finite nonnegative viewport pixels', 'BROWSER_POINTER_INVALID')
  }
  const handle = await host.present(host.session(session), signal)
  await host.markAgentInput(handle, 'mouse', signal)
  await withTimeout(
    handle.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 } satisfies CdpMouseParams),
    PROVIDER_TIMEOUTS.interaction,
    signal,
    'browser: hover input timed out',
  )
  return { ok: true, value: { x, y } }
}

function coveredError(name: string, frameLevel: number): BrowserError {
  const failure = new BrowserError(
    `browser: click failed: covered: ${name} receives the click over the enclosing iframe; dismiss the overlay or choose the visible control`,
    'BROWSER_CLICK_FAILED',
  )
  Object.defineProperty(failure, 'errorClass', { value: 'covered', configurable: true })
  Object.defineProperty(failure, 'frameLevel', { value: frameLevel, configurable: true })
  return failure
}

/**
 * Verify the trusted top-document click point against every embedding boundary. A page script
 * inside an OOPIF cannot see its parent, so each owner iframe is resolved by backend node id in
 * its containing renderer and compared with that renderer's hit-test result.
 */
export async function assertCdpFrameClickUncovered(
  host: FrameInputHost,
  tab: Tab,
  targetId: string,
  x: number,
  y: number,
): Promise<void> {
  let frameTargetId = targetId
  let localX = x
  let localY = y
  for (let depth = 0; depth <= 10; depth += 1) {
    const owner = await host.frameOwnerGeometry(tab, frameTargetId)
    const parentX = localX + owner.x
    const parentY = localY + owner.y
    const send = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => owner.ownerTargetId === undefined
      ? await tab.handle.sendCommand(method, params, { present: false, initialize: false })
      : await host.sendFrameCommand(tab, owner.ownerTargetId, method, params, { present: false, initialize: false })
    const resolved = await send('DOM.resolveNode', { backendNodeId: owner.backendNodeId })
    const objectId = (resolved.object as { objectId?: unknown } | undefined)?.objectId
    if (typeof objectId !== 'string') throw coveredError('IFRAME', depth)
    const answer = await send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function(x, y) {
        const hit = document.elementFromPoint(Math.round(x), Math.round(y))
        let shadowHost = false
        for (let root = this.getRootNode && this.getRootNode(); root && root.host; root = root.host.getRootNode()) {
          if (hit === root.host) shadowHost = true
        }
        if (hit === this || shadowHost) return { covered: false }
        const name = hit ? hit.tagName + (hit.id ? '#' + hit.id : '') : 'nothing'
        return { covered: true, name }
      }`,
      arguments: [{ value: parentX }, { value: parentY }],
      returnByValue: true,
    })
    const result = (answer.result as { value?: unknown } | undefined)?.value as { covered?: boolean; name?: string } | undefined
    if (result?.covered === true) throw coveredError(result.name ?? 'overlay', depth)
    if (owner.ownerTargetId === undefined) return
    frameTargetId = owner.ownerTargetId
    localX = parentX
    localY = parentY
  }
  throw new BrowserError('browser: click failed: frame ancestry cycle', 'BROWSER_CLICK_FAILED')
}
