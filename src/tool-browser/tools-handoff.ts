/**
 * Challenge handoff prototype (issue #503, option B): open the blocked page in a
 * carrier the human can actually see, then let the normal takeover flow ask them
 * to finish it there.
 *
 * PROTOTYPE ONLY: this switches `browser.channel` (persisted setting) and waits
 * for the plugin's five-second settings watcher to re-choose the carrier.
 * @module dsh-browser/tool-browser/tools-handoff
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SettingsStore } from '../host/settings-store.ts'
import { getLastOpen, setLastOpen } from '../host/open-slot.ts'
import { agentOf, ensureSession, taskKey, type ToolDefinition, type ToolScope } from './state.ts'
import { HANDOFF_CARRIERS, HANDOFF_FRESH_SESSION_NOTE, HANDOFF_SAME_CARRIER_NOTE, handoffEnabled, planHandoff } from './handoff-plan.ts'

/** Carriers a handoff may target (the explicit, visible external ones). */
const delay = (ms: number): Promise<void> => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.() })

/** Define dsh_browser_handoff (prototype) for one apply. */
export function handoffTool(scope: ToolScope): ToolDefinition {
  const { ctx, state } = scope
  return defineTool({
    name: 'dsh_browser_handoff',
    description: 'PROTOTYPE (issue #503 option B), OPT-IN: when a human-verification wall (`recovery: "takeover"`) cannot be presented by the current carrier (e.g. a headless `dsh web` host), hand the page to a visible carrier. Requires browser.allowHandoff = true in the settings (default off; otherwise it refuses without changing anything). Switches browser.channel to the chosen carrier, opens the page there in that carrier\'s own profile (a fresh session, no shared cookies or form state), then call dsh_browser_request_takeover.',
    parameters: {
      carrier: { type: 'string', required: true, enum: [...HANDOFF_CARRIERS], description: 'Visible carrier to hand the page to.' },
      url: { type: 'string', description: 'Page to hand off. Defaults to the URL this task opened last.' },
      reason: { type: 'string', required: true, description: 'Why this handoff is needed (1-1000 characters).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          carrier: { type: 'string', required: true },
          previousChannel: { type: 'string', required: true },
          url: { type: 'string', required: true },
          title: { type: 'string' },
          handedOff: { type: 'boolean', required: true },
          note: { type: 'string', required: true },
          next: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (!args.reason.trim()) throw new Error('dsh_browser_handoff: reason must not be empty.')
      if (args.reason.length > 1000) throw new Error('dsh_browser_handoff: reason is too long.')
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      const last = getLastOpen()
      const url = args.url ?? (last?.owner === key ? last.url : undefined)
      if (url === undefined || url === '') throw new Error('dsh_browser_handoff: pass the url to hand off (no page was opened by this task).')
      let parsed: URL
      try { parsed = new URL(url) } catch { throw new Error(`dsh_browser_handoff: invalid url ${url}`) }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('dsh_browser_handoff: only http(s) urls can be handed off.')
      const store = new SettingsStore()
      // Opt-in (issue #503): the maintainer asked for the switch to be off by default and
      // never silent. Refuse before touching the channel; tell the model how to turn it on.
      if (!handoffEnabled(store.get().browser.allowHandoff)) {
        throw new Error('dsh_browser_handoff is opt-in and off by default. Enable "Allow challenge handoff" (browser.allowHandoff) in the dsh-builtin-browser settings first; nothing was switched. The normal dsh_browser_request_takeover flow is unchanged.')
      }
      const previousChannel = store.get().browser.channel
      const handedOff = previousChannel !== args.carrier
      if (handedOff) {
        store.update({ browser: { channel: args.carrier } })
        /* The plugin re-evaluates browser.channel from the settings file every five seconds
           (entry-settings-watch.ts) and chooseCarrier() is re-entrant: wait for that pass
           before opening, otherwise the session would be created on the carrier we leave. */
        await delay(6_500)
      }
      const session = await ensureSession(browser, state, key, agentOf(exec), true)
      await browser.openUrl(session, { url, presentation: 'visible' }, exec.signal)
      state.presentationByTask.set(key, 'visible')
      setLastOpen(url, Date.now(), key, 'builtin')
      const snapshot = await browser.snapshot(session, exec.signal)
      return {
        ok: true,
        carrier: args.carrier,
        previousChannel,
        url: snapshot.url,
        ...snapshot.title === undefined ? {} : { title: snapshot.title },
        handedOff,
        note: handedOff ? HANDOFF_FRESH_SESSION_NOTE : HANDOFF_SAME_CARRIER_NOTE,
        next: 'Call dsh_browser_request_takeover now: the human must finish the challenge in this carrier.',
      }
    },
  })
}
