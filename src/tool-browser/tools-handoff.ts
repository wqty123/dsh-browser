/**
 * Challenge handoff (issue #503, option B): open the blocked page in a carrier
 * the human can actually see, then let the normal takeover flow ask them to
 * finish it there.
 * @module dsh-browser/tool-browser/tools-handoff
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SettingsStore } from '../host/settings-store.ts'
import { getLastOpen, setLastOpen } from '../host/open-slot.ts'
import { rechooseCarrier } from '../browser-electron/carrier-control.ts'
import { agentOf, ensureSession, taskKey, type ToolDefinition, type ToolScope } from './state.ts'
import { HANDOFF_CARRIERS, HANDOFF_FRESH_SESSION_NOTE, HANDOFF_SAME_CARRIER_NOTE, handoffEnabled, planHandoff } from './handoff-plan.ts'

const delay = (ms: number): Promise<void> => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.() })

/** Define dsh_browser_handoff for one apply. */
export function handoffTool(scope: ToolScope): ToolDefinition {
  const { ctx, state } = scope
  return defineTool({
    name: 'dsh_browser_handoff',
    description: 'OPT-IN: when a human-verification wall (`recovery: "takeover"`) cannot be presented by the current carrier (e.g. a headless `dsh web` host), hand the page to a visible carrier. Requires browser.allowHandoff = true in the settings (default off; otherwise it refuses without changing anything). Switches browser.channel to the chosen carrier, opens the page there in that carrier\'s own profile (a fresh session, no shared cookies or form state), then call dsh_browser_request_takeover.',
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
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      const store = new SettingsStore()
      // Opt-in (issue #503): the maintainer asked for the switch to be off by default and
      // never silent. Refuse before touching the channel; tell the model how to turn it on.
      if (!handoffEnabled(store.get().browser.allowHandoff)) {
        throw new Error('dsh_browser_handoff is opt-in and off by default. Enable "Allow challenge handoff" (browser.allowHandoff) in the dsh-builtin-browser settings first; nothing was switched. The normal dsh_browser_request_takeover flow is unchanged.')
      }
      const plan = planHandoff({
        owner: key,
        channel: store.get().browser.channel,
        carrier: args.carrier,
        url: args.url,
        reason: args.reason,
        last: getLastOpen(),
      })
      if (plan.handedOff) {
        store.update({ browser: { channel: plan.carrier } })
        // In the normal plugin process the browser-electron entry reselects immediately through
        // this internal seam. The five-second file watcher remains the compatibility fallback for
        // split/older runtimes; without it the first session would still be created on the carrier
        // we are leaving.
        if (!rechooseCarrier()) await delay(6_500)
      }
      const session = await ensureSession(browser, state, key, agentOf(exec), true)
      await browser.openUrl(session, { url: plan.url, presentation: 'visible' }, exec.signal)
      state.presentationByTask.set(key, 'visible')
      setLastOpen(plan.url, Date.now(), key, 'builtin')
      const snapshot = await browser.snapshot(session, exec.signal)
      return {
        ok: true,
        carrier: plan.carrier,
        previousChannel: plan.previousChannel,
        url: snapshot.url,
        ...snapshot.title === undefined ? {} : { title: snapshot.title },
        handedOff: plan.handedOff,
        note: plan.handedOff ? HANDOFF_FRESH_SESSION_NOTE : HANDOFF_SAME_CARRIER_NOTE,
        next: 'Call dsh_browser_request_takeover now: the human must finish the challenge in this carrier.',
      }
    },
  })
}
