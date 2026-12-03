import type { Context } from '@deepseek-ai/cordis'
import type { BrowserChallenge } from '../browser/types.ts'
import { carrierTakeoverTarget } from '../browser/takeover-target.ts'
import type { ToolBrowserState } from './state.ts'

/**
 * Present a background page that has reached a human-only challenge. This is escalation, not a
 * presentation change: normal background automation stays quiet, while the takeover path may reveal
 * exactly the blocked page. Failure is best-effort because the challenge result itself remains useful.
 */
export async function escalateHumanChallenge(
  browser: NonNullable<Context['browser']>,
  state: ToolBrowserState,
  owner: string,
  challenge: BrowserChallenge | undefined,
): Promise<void> {
  if (challenge?.blocked !== true || challenge.recovery !== 'takeover') return
  if (state.presentationByTask.get(owner) !== 'background') return
  try {
    const target = carrierTakeoverTarget(browser, owner)
    if (target?.reveal !== undefined) {
      await target.reveal()
      return
    }
    // A panel session is already the human surface, so it has no separate carrier target.
    // Escalate through the runtime instead: resolving the session picks the exact provider
    // that owns the page, and a user switch selects the challenged tab in that sidebar.
    const session = state.authority.sessionFor(owner)
    if (session === undefined) return
    const tabs = await browser.listTabs(session)
    const tab = tabs.find(candidate => candidate.active) ?? tabs[0]
    if (tab !== undefined) await browser.switchTab(session, tab.id, { user: true })
  } catch {
    // A headless/no-display carrier honestly cannot present; request_takeover reports that boundary.
  }
}
