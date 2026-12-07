/**
 * Navigation, tab, history, session and start-page shortcut tools.
 * @module dsh-browser/tool-browser/tools-navigation
 */

import { panelHostsForOwner, setLastOpen } from '../host/open-slot.ts'
import { guestTargetAllowed } from '../host/guest-route.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CHALLENGE_SCHEMA, challengeBanner, reportChallenge, type ChallengeReport } from './block-recovery.ts'
import { createShortcutStore, type ShortcutSettings } from '../host/startpage-shortcuts.ts'
import type { BrowserSessionId } from '../browser/types.ts'
import { resolveTabHandle, scopedTabs, sessionWireId, tabWireId } from '../browser/handles.ts'
import { ELEMENT_ITEM_SCHEMA, projectElement } from './element-fields.ts'
import { readSurface, enforceSurface, assertSurfaceCanHost, assertAllowed, agentOf, taskKey, rememberSession, ensureSession, panelBound, webPanelManualNavigationAvailable, executionSnapshotFor, type ToolScope, type ToolDefinition } from './state.ts'
import { escalateHumanChallenge } from './challenge-escalation.ts'
import { formatSnapshot } from './tools-observation.ts'
import { blockRetryDelayMs } from '../browser/anti-bot.ts'
import { referenceOwnerKey } from '../reference-owner.ts'
import { effectProperties, effectText, mutationReceipt, receiptUrl, pageFingerprint } from './probe-client.ts'
import { interactionEffect } from './interaction-effect.ts'

/** Sleep, cut short by the call's cancellation. */

const { url: _effectUrl, ...openEffectProperties } = effectProperties

function openReceipt(url: string, dispatch: 'ok' | 'manual' = 'ok'): { ok: boolean; action: string; target: string; dispatch: string; verified?: boolean; pageChanged: boolean; navigated: boolean; url: string; outcome: string; next: string } {
  return {
    ok: true, action: 'open', target: 'navigation', dispatch,
    ...dispatch === 'ok' ? { verified: true } : {},
    pageChanged: true, navigated: true, url: receiptUrl(url) ?? url,
    outcome: 'unknown', next: 'observe',
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) { reject(signal.reason); return }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
    const abort = (): void => { clearTimeout(timer); reject(signal?.reason) }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/**
 * Refuse the bare DSH web root, which answers 401 and looks like a real page.
 *
 * The address comes from `DSH_WEB_URL`, which the harness exports to its children — NOT from a
 * hardcoded port. This machine's GUI has run on 3080 and on 19387, so a number would stop matching
 * exactly when the guard is needed, and the trap is not a port anyway: it is the SHAPE. A loopback
 * address at its root with no token renders as an unauthenticated 401 page, which an agent reads
 * as the site it meant to open.
 * @param rawUrl - the address a caller asked to open.
 */
export function assertNotBareDshWebUrl(rawUrl: string): void {
  const advertised = process.env.DSH_WEB_URL
  if (typeof advertised !== 'string' || advertised === '') return
  let target: URL
  let dsh: URL
  try {
    target = new URL(rawUrl)
    dsh = new URL(advertised)
  } catch {
    return // not a URL this guard can judge; the provider's own admission is the next gate
  }
  if (target.origin !== dsh.origin) return
  if (target.pathname !== '/') return
  // The authenticated URL printed by `dsh web` carries a token; the bare root does not.
  if (target.searchParams.has('token')) return
  throw new Error(
    'dsh_browser_open: refusing the bare DSH web root (' + dsh.origin + '/) because it carries no '
    + 'authentication token, so it answers with a 401 page that reads like a real site. Open the '
    + 'target site instead; to open DSH itself, use the authenticated URL printed by `dsh web`.',
  )
}

/**
 * Define this module's tools for one apply.
 * @param scope - the apply's context, settings and per-apply state.
 * @returns the tool definitions, for the entry to register.
 */
export function navigationTools(scope: ToolScope): ToolDefinition[] {
  const { ctx, config, state, timeoutMs, maxWaitMs, surface } = scope
  const tools: ToolDefinition[] = []

  // The start page's shared shortcut list, reached through the settings section the
  // sidebar edits. Built lazily for the same reason `references()` is: the settings
  // service is registered by another entry and may not exist yet at apply time.
  const startpageShortcuts = createShortcutStore(() => ctx.get('settings') as unknown as ShortcutSettings | undefined)

  tools.push(defineTool({
    name: 'dsh_browser_shortcuts',
    description: 'Read or edit the Sidebar Browser start page shortcuts — the shared website entries a human sees on an empty tab. action=list returns them, action=add appends one (title + http(s) url required, http:// or https:// only, at most 48 entries), action=remove drops one by id. The list is shared with the sidebar UI: an entry added here appears on the next empty tab for every conversation, and one a human adds appears here.',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'add', 'remove'], description: 'list the shortcuts, add one, or remove one by id.' },
      title: { type: 'string', description: 'Display title (add). At most 80 characters.' },
      url: { type: 'string', description: 'Destination (add): a full http:// or https:// address.' },
      id: { type: 'string', description: 'Shortcut id (remove), as returned by list or add.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          shortcuts: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string', required: true },
                url: { type: 'string', required: true },
                iconKey: { type: 'string' },
              },
            },
          },
          changed: { type: 'string', description: 'What the call changed: added <id>, removed <id>, or empty for list.' },
          ...effectProperties,
        },
      },
      render: (_args, value) => {
        const rows = value.shortcuts as Array<{ id: string; title: string; url: string }>
        const changed = typeof value.changed === 'string' && value.changed !== '' ? `${value.changed}\n` : ''
        const body = rows.length === 0
          ? '(the start page has no shortcuts)'
          : rows.map(row => `- ${row.title} -> ${row.url}  [${row.id}]`).join('\n')
        return [{ type: 'text', text: `${changed}${rows.length} shortcut(s):\n${body}` }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_shortcuts', taskKey(exec))
      try {
        if (args.action === 'list') {
          const reading = startpageShortcuts.list()
          return { shortcuts: reading.shortcuts.map(row => ({ ...row })), changed: '', ...mutationReceipt('shortcuts', { action: 'list' }) }
        }
        if (args.action === 'add') {
          const result = await startpageShortcuts.add({ title: args.title, url: args.url })
          return { shortcuts: result.shortcuts.map(row => ({ ...row })), changed: `added ${result.shortcut.id}`, ...mutationReceipt('shortcuts', { action: 'add', id: result.shortcut.id }) }
        }
        if (typeof args.id !== 'string' || args.id === '') throw new Error('remove needs the shortcut id')
        const result = await startpageShortcuts.remove(args.id)
        return {
          shortcuts: result.shortcuts.map(row => ({ ...row })),
          changed: result.removed ? `removed ${args.id}` : `${args.id} was not in the list`,
          ...mutationReceipt('shortcuts', { action: 'remove', id: args.id }, result.removed),
        }
      } catch (error) {
        // The store reports refusals as typed errors; a tool must not answer with a stack.
        throw new Error(`start page shortcuts: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_open',
    description: 'Open a URL on the selected controllable surface (default: panel). Use presentation:"visible" when the human explicitly asked to see the page (default) and presentation:"background" for scraping/extraction/background automation; background stays out of the way on whatever carrier can host it, falls back to the builtin carrier when no panel exists, and automatically escalates a human-verification page for takeover. Success returns a live snapshot and supports subsequent browser tools on that same page. On a Web iframe host without a controllable sidebar the page is still placed for manual navigation and returns carrier "web-panel-manual"; automation tools then refuse explicitly instead of guessing. Reading tools never start another browser. newTab is optional on CDP surfaces. Never treat the bare DSH host (e.g. http://127.0.0.1:<port>/) as the target — it needs the authenticated URL printed by `dsh web`, and the bare root is refused. On a blocked page (403, access denied, bot wall), follow any CHALLENGE banner or try the site\'s JSON/API, sitemap, search results, or archives before reporting a blocker.',
    parameters: {
      url: { type: 'string', required: true, description: 'The URL to open (HTTP/HTTPS).' },
      newTab: { type: 'boolean', description: 'Open in a new tab instead of the active one.' },
      // Explicit per-call surface. "panel" (default) places the page in the DSH sidebar and opens no
      // window; "builtin" drives the plugin's own browser, which is what debugging DSH itself needs.
      surface: { type: 'string', enum: ['panel', 'builtin'], description: 'panel (default): the DSH sidebar only; builtin: the plugin browser, for background automation or debugging DSH itself.' },
      presentation: { type: 'string', enum: ['visible', 'background'], description: 'visible (default): the page may be presented to the human, as when they explicitly ask to open a site. background: use for scraping/extraction/background automation; do not pull focus or present a window unless a later human takeover is needed.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          title: { type: 'string' },
          carrier: { type: 'string' },
          truncated: { type: 'boolean' },
          elements: {
            type: 'array',
            required: true,
            // Same shared item schema as dsh_browser_open's, so the two cannot drift apart.
            items: ELEMENT_ITEM_SCHEMA,
          },
          challenge: CHALLENGE_SCHEMA,
          ...openEffectProperties,
        },
      },
      // dsh_browser_open is an overview of what just loaded, not a locator: it has no
      // `coords` parameter, so coordinates stay off here (dsh_browser_snapshot owns
      // that switch for callers that actually target pixels).
      render: (_args, value) => [{ type: 'text', text: value.carrier === 'web-panel-manual'
        ? `Opened ${String(value.url)} in the Web sidebar in manual-navigation mode. Live snapshots and automation are unavailable on this carrier; use surface: "builtin" or a CDP-backed Chrome/Edge/Desktop sidebar for automation.`
        : formatSnapshot(value, {}) }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // opens tabs / navigates; exclusive within a task
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_open', taskKey(exec))
      assertNotBareDshWebUrl(args.url)
      // ONE surface per open. On the Web shell the reader's sidebar is the browsing surface; opening the
      // plugin's own browser as well produced two live views of the same page (reported as "you opened the
      // built-in browser AND the sidebar at once"). `browser.surface` decides: "panel" (default on Web)
      // places the page in the sidebar and opens no window; "builtin" is the debugging surface.
      const surfaceHint = (args as { surface?: 'panel' | 'builtin' }).surface
      const key = taskKey(exec)
      const presentation = (args as { presentation?: 'visible' | 'background' }).presentation
        ?? state.presentationByTask.get(key)
        ?? 'visible'
      const surface = enforceSurface(surfaceHint ?? readSurface(), args.url)
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      if (surface === 'panel') {
        const preceding = state.pendingPanelOpens.get(key)
        let previous: BrowserSessionId | undefined
        let session: BrowserSessionId | undefined
        const opening = (async () => {
          await preceding
          await state.authority.pendingOpenFor(key)
          previous = state.authority.sessionFor(key)
          const target = new URL(args.url)
          if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('dsh_browser_open: panel requires an HTTP/HTTPS URL')
          exec.signal?.throwIfAborted()
          session = panelBound(state, key) && previous !== undefined && browser.exists(previous)
            ? previous : await browser.openPanel?.(key)
          if (session === undefined) {
            if (presentation === 'background' && surfaceHint !== 'panel') return undefined
            assertSurfaceCanHost(surface, args.url)
            exec.signal?.throwIfAborted()
            if (webPanelManualNavigationAvailable()) {
              // The Web iframe is a manual-navigation carrier: it can display the proxied page,
              // but it has no CDP session. Record that state instead of pretending the open failed
              // or silently starting another browser.
              const hosts = panelHostsForOwner(referenceOwnerKey(key))
              let admitted = await guestTargetAllowed(target)
              for (const host of hosts) {
                if (!admitted) break
                admitted = await guestTargetAllowed(target, host)
              }
              if (!admitted) {
                throw Object.assign(
                  new Error('dsh-builtin-browser: the Web sidebar guest proxy cannot safely load this target; use surface: "builtin" for local, private, credentialed, or unresolvable URLs'),
                  { code: 'BROWSER_GUEST_TARGET_UNAVAILABLE' },
                )
              }
              exec.signal?.throwIfAborted()
              setLastOpen(args.url, Date.now(), key, 'panel')
              rememberSession(browser, state, key, agentOf(exec), undefined, args.url)
              state.presentationByTask.set(key, presentation)
              return { carrier: 'web-panel-manual', elements: [], truncated: false, ...openReceipt(args.url, 'manual') }
            }
            const unavailable = Object.assign(
              new Error('dsh-builtin-browser: this host has no controllable sidebar to place the page in; pass surface: "builtin" to open it in a browser window instead'),
              { code: 'BROWSER_PANEL_UNAVAILABLE' },
            )
            throw unavailable
          }
          await browser.openUrl(session, { url: args.url, ...args.newTab === true ? { newTab: true } : {}, presentation }, exec.signal)
          state.presentationByTask.set(key, presentation)
          const snapshot = await browser.snapshot(session, exec.signal)
          exec.signal?.throwIfAborted()
          rememberSession(browser, state, key, agentOf(exec), session, args.url)
          return {
            ...snapshot.title !== undefined ? { title: snapshot.title } : {},
            elements: snapshot.elements.map(el => projectElement(el)),
            truncated: snapshot.truncated,
            ...snapshot.challenge !== undefined ? { challenge: reportChallenge(snapshot.challenge, snapshot.url) } : {},
            ...openReceipt(snapshot.url),
          }
        })()
        const pending = opening.then(() => {})
        state.pendingPanelOpens.set(key, pending)
        void pending.catch(() => {})
        try {
          const opened = await opening
          if (opened !== undefined) return opened
        } catch (error) {
          if (session !== undefined && session !== previous) await state.authority.discard(browser, key, session, 'open-failed').catch(() => {})
          throw error
        } finally {
          if (state.pendingPanelOpens.get(key) === pending) state.pendingPanelOpens.delete(key)
        }
      }
      await state.pendingPanelOpens.get(key)
      await state.authority.pendingOpenFor(key)
      if (panelBound(state, key)) await state.authority.release(browser, key, 'switch-surface')
      const existing = state.authority.sessionFor(key)
      const fresh = args.newTab !== true && (existing === undefined || !browser.exists(existing))
      let session = await ensureSession(browser, state, key, agentOf(exec), true)
      try {
        await browser.openUrl(session, {
          url: args.url,
          ...args.newTab === true ? { newTab: true } : {},
          ...{ presentation },
        }, exec.signal)
        state.presentationByTask.set(key, presentation)
      } catch (error) {
        // The human's browser is already running on its own profile: the launch hands the request over and
        // exits with code 0. A new window opened inside THEIR browser with their logins — what "use my
        // Edge" means — it is simply not driveable, because their instance has no debugging port.
        const message = error instanceof Error ? error.message : String(error)
        if (!/exited immediately after launch \(exit code 0\)/u.test(message)) throw error
        return { carrier: 'launched-user-profile', title: '', elements: [], truncated: false, ...openReceipt(args.url, 'manual') }
      }
      // Hand the page to the Web sidebar as well, except when the user explicitly selected an
      // installed Chrome/Edge channel (issue #106: do not double-open the page in the sidebar).
      const selectedChannel = executionSnapshotFor(exec, scope.execution).policy.browser.channel
      if (selectedChannel !== 'chrome' && selectedChannel !== 'edge') {
        try { setLastOpen(args.url, Date.now()) } catch { /* best effort */ }
      }
      let snapshot: Awaited<ReturnType<typeof browser.snapshot>>
      try {
        snapshot = await browser.snapshot(session, exec.signal)
      } catch (error) {
        // The human's browser is ALREADY running on its own profile, so a launch hands the request over
        // and the launcher exits with code 0. That is not a failure: a new window opened inside THEIR
        // browser, with their logins, which is exactly what "use my Edge" means. It is only undriveable,
        // because their instance has no debugging port. Report the page, not an error.
        const message = error instanceof Error ? error.message : String(error)
        if (!/exited immediately after launch \(exit code 0\)/u.test(message)) throw error
        return {
          carrier: 'launched-user-profile',
          title: '',
          elements: [],
          truncated: false,
          ...openReceipt(args.url, 'manual'),
        }
      }
      // A refusal (access denied, 429, empty 403) gets exactly one more try: after a pause, and in a
      // fresh session when this open started the task's browser, so nothing the first attempt left
      // behind rides along. Human verifications and network blocks are never retried — the first
      // goes to the human, the second is an environment limit — and a second refusal is reported
      // with the fallback routes instead of being tried again.
      let retried = false
      if (snapshot.challenge?.blocked === true && snapshot.challenge.recovery === 'retry') {
        retried = true
        if (fresh) {
          // The refused page goes too: a closed session leaves its pages to the browser, and the
          // retry must not leave a second copy of the wall behind in the human's window.
          for (const tab of await browser.listTabs(session).catch(() => [])) await browser.closeTab(session, tab.id).catch(() => {})
          await state.authority.release(browser, key, 'retry').catch(() => {})
        }
        await pause(blockRetryDelayMs(), exec.signal)
        if (fresh) session = await ensureSession(browser, state, key, agentOf(exec), true)
        // `navigate`, not `openUrl`: an open adopts a page already showing this URL, which here is
        // the refused page itself, and the retry would read it again without asking the site.
        await browser.navigate(session, { url: args.url }, exec.signal)
        snapshot = await browser.snapshot(session, exec.signal)
      }
      await escalateHumanChallenge(browser, state, key, snapshot.challenge)
      return {
        carrier: String((globalThis as unknown as Record<string, unknown>).__dshBrowserCarrier ?? 'bundled'),
        ...snapshot.title !== undefined ? { title: snapshot.title } : {},
        elements: snapshot.elements.map(el => projectElement(el)),
        truncated: snapshot.truncated,
        ...snapshot.challenge !== undefined ? { challenge: reportChallenge(snapshot.challenge, snapshot.url, retried) } : {},
        ...openReceipt(snapshot.url, 'ok'),
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_wait',
    description: 'Wait for text to appear or disappear, a URL or selector to match, or a fixed time to pass. Returns the satisfied condition or what was still missing; a miss is evidence, not an error.',
    parameters: {
      timeoutMs: { type: 'number', description: 'Maximum wait in ms (default 30000).' },
      text: { type: 'string', description: 'Visible text that must appear.' },
      textGone: { type: 'string', description: 'Visible text that must disappear. When text is also supplied, either text outcome satisfies the text condition.' },
      url: { type: 'string', description: 'Expected page URL (exact or same-origin prefix), e.g. the URL you opened.' },
      selector: { type: 'string', description: 'CSS selector that must exist.' },
      timeMs: { type: 'number', description: 'Fixed time that must pass, in ms.' },
      match: { type: 'string', enum: ['all', 'any'], description: 'all (default): every unrelated supplied condition must be met; any: finish at the first satisfied condition.' },
      loaded: { type: 'boolean', description: 'Also require the page load to reach interactive/complete. Default true only when no other condition is supplied.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ready: { type: 'boolean', required: true },
          reason: { type: 'string', required: true },
          satisfied: { type: 'array', items: { type: 'string' } },
          missing: { type: 'array', items: { type: 'string' } },
          conditions: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
            kind: { type: 'string', enum: ['text', 'textGone', 'url', 'selector', 'time', 'load'], required: true },
            expected: { type: 'string', required: true },
            satisfied: { type: 'boolean', required: true },
            actual: { type: 'string' },
          } } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.ready
        ? `Wait satisfied: ${Array.isArray(value.satisfied) && value.satisfied.length > 0 ? value.satisfied.join('; ') : value.reason}`
        : `Wait timed out: ${Array.isArray(value.missing) && value.missing.length > 0 ? value.missing.join('; ') : value.reason}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      for (const [name, value] of [['timeoutMs', args.timeoutMs], ['timeMs', args.timeMs]] as const) {
        if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new Error(`dsh_browser_wait: ${name} must be a non-negative finite number`)
      }
      if (args.text !== undefined && args.text === '') throw new Error('dsh_browser_wait: text must not be empty')
      if (args.textGone !== undefined && args.textGone === '') throw new Error('dsh_browser_wait: textGone must not be empty')
      const hasCondition = args.text !== undefined || args.textGone !== undefined || args.url !== undefined || args.selector !== undefined || args.timeMs !== undefined
      if (args.loaded === false && !hasCondition) throw new Error('dsh_browser_wait: pass a text, textGone, url, selector or timeMs condition when loaded is false')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const result = await browser.waitFor(session, {
        // Capped so an over-budget argument returns the documented verdict (see maxWaitMs)
        // rather than aborting the whole tool call.
        ...args.timeoutMs !== undefined ? { timeoutMs: Math.min(args.timeoutMs, maxWaitMs) } : {},
        ...args.url !== undefined ? { url: args.url } : {},
        ...args.selector !== undefined ? { selector: args.selector } : {},
        ...args.text !== undefined ? { text: args.text } : {},
        ...args.textGone !== undefined ? { textGone: args.textGone } : {},
        ...args.timeMs !== undefined ? { timeMs: args.timeMs } : {},
        ...args.match !== undefined ? { match: args.match } : {},
        ...args.loaded !== undefined ? { loaded: args.loaded } : {},
      }, exec.signal)
      return {
        ready: result.ready,
        reason: result.reason,
        ...result.satisfied !== undefined ? { satisfied: [...result.satisfied] } : {},
        ...result.missing !== undefined ? { missing: [...result.missing] } : {},
        ...result.conditions !== undefined ? { conditions: result.conditions.map(condition => ({ ...condition })) } : {},
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_back',
    description: 'Go back one step in the current browser page history. A no-op when there is no previous entry.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { back: { type: 'boolean', required: true }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: `${value.back ? 'Went back.' : 'Failed.'}${effectText(value)}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // mutates page state; exclusive within a task
    async execute(_args, exec) {
      assertAllowed(state, 'dsh_browser_back', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const before = await pageFingerprint(browser, session)
      await browser.back(session, exec.signal)
      return { back: true, ...await interactionEffect(browser, state, exec, session, before, { action: 'back', target: 'history' }, exec.signal) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_forward',
    description: 'Go forward one step in the current browser page history. A no-op when there is no next entry.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { forward: { type: 'boolean', required: true }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: `${value.forward ? 'Went forward.' : 'Failed.'}${effectText(value)}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // mutates page state; exclusive within a task
    async execute(_args, exec) {
      assertAllowed(state, 'dsh_browser_forward', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const before = await pageFingerprint(browser, session)
      await browser.forward(session, exec.signal)
      return { forward: true, ...await interactionEffect(browser, state, exec, session, before, { action: 'forward', target: 'history' }, exec.signal) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_refresh',
    description: 'Reload the current page (like a browser\'s refresh button). Use after a page got stuck, to apply script changes, or to re-fetch a page.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { refreshed: { type: 'boolean', required: true }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: `${value.refreshed ? 'Page reloaded.' : 'Failed.'}${effectText(value)}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // reloads the page; exclusive within a task
    async execute(_args, exec) {
      assertAllowed(state, 'dsh_browser_refresh', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const before = await pageFingerprint(browser, session)
      await browser.reload(session, exec.signal)
      return { refreshed: true, ...await interactionEffect(browser, state, exec, session, before, { action: 'refresh', target: 'page' }, exec.signal) }
    },
  }))

  if (config.tabTools !== false) {
    tools.push(defineTool({
      name: 'dsh_browser_list_tabs',
      description: 'List the browser session\'s tabs with their URLs and which is active.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tabs: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  url: { type: 'string', required: true },
                  active: { type: 'boolean', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: (value.tabs as { id: string; url: string; active: boolean }[])
            .map(t => `${t.active ? '*' : ' '} ${t.id} ${t.url}`).join('\n'),
        }],
      },
      timeoutMs,
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        const browser = ctx.get('browser')
        if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
        const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
        const tabs = await browser.listTabs(session)
        return { tabs: scopedTabs(state.authority.handle(taskKey(exec), session), tabs).map(t => ({ id: t.id, url: t.url, active: t.active })) }
      },
    }))

    tools.push(defineTool({
      name: 'dsh_browser_switch_tab',
      description: 'Switch the browser session to a tab by id (from dsh_browser_list_tabs).',
      parameters: {
        tabId: { type: 'string', required: true, description: 'The tab id to switch to.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { switched: { type: 'boolean', required: true }, ...effectProperties } },
        render: (_args, value) => [{ type: 'text', text: value.switched ? 'Switched.' : 'Tab not found.' }],
      },
      timeoutMs,
      isConcurrencySafe: () => false, // mutates the active tab; exclusive within a task
      async execute(args, exec) {
        assertAllowed(state, 'dsh_browser_switch_tab', taskKey(exec))
        const browser = ctx.get('browser')
        if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
        const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
        const handle = resolveTabHandle(state.authority.handle(taskKey(exec), session), args.tabId)
        await browser.switchTab(session, tabWireId(handle))
        return { switched: true, ...mutationReceipt('switch_tab', { tabId: args.tabId }) }
      },
    }))

    tools.push(defineTool({
      name: 'dsh_browser_close_tab',
      description: 'Close a browser tab by id. Closing the active tab activates the next.',
      parameters: {
        tabId: { type: 'string', required: true, description: 'The tab id to close.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { closed: { type: 'boolean', required: true }, ...effectProperties } },
        render: (_args, value) => [{ type: 'text', text: value.closed ? 'Closed.' : 'Tab not found.' }],
      },
      timeoutMs,
      isConcurrencySafe: () => false, // mutates the tab list; exclusive within a task
      async execute(args, exec) {
        assertAllowed(state, 'dsh_browser_close_tab', taskKey(exec))
        const browser = ctx.get('browser')
        if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
        const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
        const handle = resolveTabHandle(state.authority.handle(taskKey(exec), session), args.tabId)
        await browser.closeTab(session, tabWireId(handle))
        return { closed: true, ...mutationReceipt('close_tab', { tabId: args.tabId }) }
      },
    }))

    tools.push(defineTool({
      name: 'dsh_browser_reset',
      description: 'Close every tab in this browser session and start fresh with one blank tab.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { reset: { type: 'boolean', required: true }, ...effectProperties } },
        render: (_args, value) => [{ type: 'text', text: value.reset ? 'Browser reset.' : 'Failed.' }],
      },
      timeoutMs,
      isConcurrencySafe: () => false, // closes every tab; exclusive within a task
      async execute(_args, exec) {
        assertAllowed(state, 'dsh_browser_reset', taskKey(exec))
        const browser = ctx.get('browser')
        if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
        const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
        await browser.reset(session)
        return { reset: true, ...mutationReceipt('reset', 'browser') }
      },
    }))
  }

  tools.push(defineTool({
    name: 'dsh_browser_history',
    description: 'List the browser session\'s recorded operation history (navigate/execute/click/type), newest last, with per-step success/error. Use to understand what the agent did and to pick a step to replay.',
    parameters: {
      verbose: { type: 'boolean', description: "Include each operation's parameters (default false). They are what you just sent, so they are omitted unless asked for." },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                seq: { type: 'number', required: true },
                action: { type: 'string', required: true },
                ok: { type: 'boolean', required: true },
                params: { type: 'object', additionalProperties: true, required: true },
                result: { type: 'string' },
                error: { type: 'string' },
              },
            },
          },
        },
      },
      render: (args, value) => {
        const entries = value.entries as Array<{ seq: number; action: string; ok: boolean; params: Record<string, unknown>; result?: string; error?: string }>
        if (entries.length === 0) return [{ type: 'text', text: '(no recorded operations yet)' }]
        // The parameters are what the caller itself just sent, so echoing them back is cost
        // without information — measured at 18,162 characters for 200 operations, of which the
        // per-entry params dominated. Only the tail is shown by default: the recent steps are
        // what a caller reasons about, and the count leads so the tail is not mistaken for all.
        const recent = entries.slice(-20)
        const omitted = entries.length - recent.length
        const lines = recent.map(e => `#${e.seq} ${e.action} ${e.ok ? 'ok' : 'FAIL'}${e.result !== undefined ? ` -> ${e.result}` : ''}${e.error !== undefined ? ` !! ${e.error}` : ''}${args.verbose === true ? ` ${JSON.stringify(e.params)}` : ''}`)
        const header = omitted > 0
          ? `${entries.length} operations recorded; showing the last ${recent.length} (${args.verbose === true ? '' : ' (pass verbose: true for parameters)'}):`
          : `${entries.length} operation(s):`
        return [{ type: 'text', text: `${header}\n${lines.join('\n')}` }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const entries = await browser.history(session)
      const rendered = entries.map(e => {
        const params = JSON.parse(JSON.stringify(e.params)) as Record<string, unknown>
        // Typed text / set values (possibly passwords) are kept verbatim in
        // the provider's history so replay can re-issue them, but must not be
        // echoed back to the model: mask them in the tool output, preserving
        // the length.
        if (e.action === 'type' && typeof params.text === 'string') {
          params.text = '*'.repeat(Math.min(params.text.length, 64)) + ` (${params.text.length} chars)`
        }
        if (e.action === 'setValue' && typeof params.value === 'string') {
          params.value = '*'.repeat(Math.min(params.value.length, 64)) + ` (${params.value.length} chars)`
        }
        // Replay of type/setValue carries the same sensitive fields.
        if (e.action === 'replay' && params.of === 'type' && typeof params.text === 'string') {
          params.text = '*'.repeat(Math.min(params.text.length, 64)) + ` (${params.text.length} chars)`
        }
        // Execute scripts may embed form tokens / credentials; mask script,
        // args, and result for both direct execute and replay-of-execute.
        const isExecute = e.action === 'execute' || (e.action === 'replay' && params.of === 'execute')
        if (isExecute) {
          if (typeof params.script === 'string') {
            params.script = `/* ${params.script.length} chars redacted */`
          }
          if (Array.isArray(params.args)) {
            params.args = params.args.map(() => '***')
          }
        }
        const row: { seq: number; action: string; ok: boolean; params: unknown; result?: string; error?: string } = {
          seq: e.seq,
          action: e.action,
          ok: e.ok,
          params,
        }
        if (isExecute && typeof e.result === 'string') {
          row.result = `[${e.result.length} chars redacted]`
        } else if (e.result !== undefined) {
          row.result = e.result
        }
        if (e.error !== undefined) row.error = e.error
        return row
      })
      return { entries: rendered as never }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_visited',
    description: 'List pages the browser has visited, newest first, from the PERSISTENT browsing history: it survives closing the browser and restarting DSH, so it is how you (or the human) find a page again afterwards. Reopen one by passing its url to dsh_browser_open. Not to be confused with dsh_browser_history, which is only the current session\'s operation log (navigate/click/type) and disappears with the session.',
    parameters: {
      limit: { type: 'number', description: 'Maximum entries to return (default 30, capped at 200).' },
      domain: { type: 'string', description: 'Only visits whose hostname contains this text (case-insensitive).' },
      query: { type: 'string', description: 'Only visits whose URL or title contains this text (case-insensitive).' },
      session: { type: 'string', description: 'Only visits recorded by this task/session label — use it to separate your own pages from another session\'s or the human\'s.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          count: { type: 'number', required: true },
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                at: { type: 'number', required: true },
                url: { type: 'string', required: true },
                title: { type: 'string' },
                session: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const entries = value.entries as Array<{ at: number; url: string; title?: string; session?: string }>
        let lastSession: string | undefined
        if (entries.length === 0) {
          return [{ type: 'text', text: '(no recorded visits — nothing has been browsed yet, or history recording is turned off in settings)' }]
        }
        return [{
          type: 'text',
          text: entries.map(entry => {
            const when = new Date(entry.at).toISOString().replace('T', ' ').slice(0, 16)
            const title = entry.title !== undefined ? `${entry.title} — ` : ''
            const tag = entry.session !== undefined && entry.session !== lastSession
              ? `  [session ${entry.session.slice(0, 8)}]`
              : ''
            lastSession = entry.session
            return `${when}  ${title}${entry.url}${tag}`
          }).join('\n'),
        }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, _exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 30
      const limit = Math.max(1, Math.min(200, Math.floor(rawLimit)))
      const domain = typeof args.domain === 'string' && args.domain.trim() !== '' ? args.domain.trim() : undefined
      const query = typeof args.query === 'string' && args.query.trim() !== '' ? args.query.trim() : undefined
      const session = typeof args.session === 'string' && args.session.trim() !== '' ? args.session.trim() : undefined
      const entries = browser.visited({
        limit,
        ...domain !== undefined ? { domain } : {},
        ...query !== undefined ? { query } : {},
        ...session !== undefined ? { session } : {},
      })
      return {
        count: entries.length,
        entries: entries.map(entry => ({
          at: entry.at,
          url: entry.url,
          ...entry.title !== undefined ? { title: entry.title } : {},
          ...entry.session !== undefined ? { session: entry.session } : {},
        })),
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_replay',
    description: 'Replay one recorded browser operation by its history sequence number (from dsh_browser_history). Navigate/click/type are re-issued against the current page; execute re-runs its script. The replayed step is appended to history as a new entry.',
    parameters: {
      seq: { type: 'number', required: true, description: 'The history entry sequence number to replay.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { replayed: { type: 'boolean', required: true }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: value.replayed ? 'Replayed.' : 'Replay failed.' }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_replay', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      await browser.replay(session, args.seq)
      return { replayed: true, ...mutationReceipt('replay', { seq: args.seq }) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_session',
    description: 'Show THIS task\'s browser session: its id and open tabs. Each task (DSH session) has its own browser session, so this reflects what your task drives. The window is shared with the human and other tasks, but tab sets and history are isolated per task.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session: { type: 'string', required: true },
          tabs: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                url: { type: 'string', required: true },
                active: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Session ${value.session}\n${(value.tabs as { id: string; url: string; active: boolean }[]).map(t => `${t.active ? '*' : ' '} ${t.id} ${t.url}`).join('\n')}`,
      }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const tabs = await browser.listTabs(session)
      const scope = state.authority.handle(taskKey(exec), session)
      return { session: sessionWireId(scope), tabs: scopedTabs(scope, tabs).map(t => ({ id: t.id, url: t.url, active: t.active })) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_reset_session',
    description: 'Reset THIS task\'s browser session: close it entirely so the next dsh_browser_* call starts a fresh session with one blank tab. Other tasks\' sessions are untouched. Use when a session is in a bad state or you want a clean slate.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { reset: { type: 'boolean', required: true }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: value.reset ? 'This task\'s browser session was closed; the next call starts fresh.' : 'Failed.' }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // closes the whole session; exclusive within a task
    async execute(_args, exec) {
      assertAllowed(state, 'dsh_browser_reset_session', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      await state.pendingPanelOpens.get(key)
      // An explicit reset closes the session entirely — pages included, whatever the session-end
      // keep-pages setting says. The mapping is detached before the close, so the next call opens a
      // fresh session even if the provider close throws (the session is half-closed).
      await state.authority.release(browser, key, 'reset', { releasePages: true })
      return { reset: true, ...mutationReceipt('reset_session', 'session') }
    },
  }))

  return tools
}
