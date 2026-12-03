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
    await target?.reveal?.()
  } catch {
    // A headless/no-display carrier honestly cannot present; request_takeover reports that boundary.
  }
}
