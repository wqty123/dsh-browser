import { WEB_PANEL_AUTOMATION_ROUTE } from '../../../assets/browser-policy.mjs'

export interface WebPanelAutomationPageState {
  readonly url: string
  readonly documentId?: string
  readonly loadId?: number
  readonly ready: boolean
}

interface AutomationCommand {
  readonly id: string
  readonly spec: Record<string, unknown>
}

interface AutomationResult {
  readonly id: string
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: string
}

/**
 * Poll the authenticated host for commands addressed to this one sandboxed iframe.
 *
 * The iframe itself is opaque by design; this loop never weakens that boundary. It only forwards a
 * command after the host has bound it to the guest's server-minted document/load identity, and the
 * guest command handler validates those identities again before evaluating it.
 */
export function connectWebPanelAutomation(options: {
  readonly owner: string
  readonly pageId: string
  readonly state: () => WebPanelAutomationPageState
  readonly run: (spec: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>
}, signal: AbortSignal): void {
  const owner = options.owner.replace(/^session-/, '')
  const completed: AutomationResult[] = []
  const seenCommandIds = new Set<string>()
  let queue: Promise<void> = Promise.resolve()
  let stopped = false
  let wakeCurrentPoll: (() => void) | undefined

  const enqueue = (command: AutomationCommand): void => {
    queue = queue.then(async () => {
      if (stopped) return
      const timeoutMs = typeof command.spec.timeoutMs === 'number' ? Math.max(1000, Math.min(65_000, command.spec.timeoutMs + 5_000)) : 35_000
      const timeout = AbortSignal.timeout(timeoutMs)
      try {
        const value = await options.run(command.spec, AbortSignal.any([signal, timeout]))
        completed.push({ id: command.id, ok: true, value })
        wakeCurrentPoll?.()
      } catch (error) {
        completed.push({ id: command.id, ok: false, error: String(error instanceof Error ? error.message : error).slice(0, 500) })
        wakeCurrentPoll?.()
      }
    }).catch(() => {})
  }

  const sleep = async (ms: number): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms)
      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(new Error('aborted'))
      }, { once: true })
    })
  }

  const poll = async (): Promise<boolean> => {
    const state = options.state()
    const stateText = JSON.stringify(state)
    const results = completed.splice(0, completed.length)
    const wake = new AbortController()
    let stateChanged = false
    const stateWatcher = setInterval(() => {
      if (JSON.stringify(options.state()) !== stateText) {
        stateChanged = true
        wake.abort()
      }
    }, 50)
    wakeCurrentPoll = () => wake.abort()
    let response: Response
    try {
      response = await fetch(WEB_PANEL_AUTOMATION_ROUTE, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ operation: 'poll', owner, pageId: options.pageId, ...state, results }),
        signal: AbortSignal.any([signal, wake.signal]),
      })
    } catch (error) {
      // Aborts used as a local wake-up can race the request body. Requeueing is safe because
      // the hub ignores duplicate results for commands it has already completed.
      if (results.length > 0) completed.unshift(...results)
      if (stateChanged) return true
      throw error
    } finally {
      clearInterval(stateWatcher)
      wakeCurrentPoll = undefined
    }
    if (!response.ok) throw new Error(`web panel automation poll failed (${response.status})`)
    const body = await response.json() as { commands?: unknown }
    const hadCommands = Array.isArray(body.commands) && body.commands.length > 0
    if (!stopped && Array.isArray(body.commands)) {
      for (const row of body.commands) {
        if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
        const command = row as Partial<AutomationCommand>
        if (typeof command.id === 'string' && command.spec !== null && typeof command.spec === 'object' && !Array.isArray(command.spec)) {
          // Poll responses may be repeated until a result reaches the hub; command ids make redelivery idempotent.
          if (!seenCommandIds.has(command.id)) {
            seenCommandIds.add(command.id)
            enqueue({ id: command.id, spec: command.spec as Record<string, unknown> })
          }
        }
      }
    }
    return hadCommands || results.length > 0
  }

  void (async () => {
    while (!stopped && !signal.aborted) {
      let immediate = false
      try { immediate = await poll() } catch { immediate = completed.length > 0 }
      if (!immediate) {
        try { await sleep(100) } catch { break }
      }
    }
  })()
  signal.addEventListener('abort', () => { stopped = true }, { once: true })
}
