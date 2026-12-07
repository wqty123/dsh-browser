/**
 * Human browser takeover tool.
 * @module dsh-browser/tool-browser/tools-takeover
 */

import { type ToolRunContext, defineTool } from '@deepseek-ai/dsh-tools'
import { TAKEOVER_TOOL, type TakeoverDecision, type TakeoverOutcome, type TakeoverSummary } from '../takeover-protocol.ts'
import { clearLastOpen, getLastOpen } from '../host/open-slot.ts'
import { taskKey, type ToolScope, type ToolDefinition } from './state.ts'
import { effectProperties, mutationReceipt } from './probe-client.ts'
import type { JsonValue } from './download-handoff.ts'
import { formatSnapshot } from './tools-observation.ts'

const { outcome: _receiptOutcome, ...effectPropertiesWithoutOutcome } = effectProperties

/** Define dsh_browser_request_takeover for one apply. */
export function takeoverTool(scope: ToolScope, approvalZh: (reason: string, instructions?: string) => string): ToolDefinition {
  const { ctx, state, takeovers } = scope
  return defineTool({
    name: 'dsh_browser_request_takeover',
    description: 'Hand the selected visible sidebar browser tab in this conversation to the human for a CAPTCHA/slider, login, 2FA or payment. Works on the Web iframe without CDP, including user-opened tabs: adopts the selected tab for this request only, without granting agent control. Never solve CAPTCHAs automatically. Requires an active turn; waits for the sidebar connection and the native card or sidebar Confirm/Skip. Repeated calls on the same tab share one request. Returns done/skipped/cancelled/unavailable plus a fresh page summary; inspect it before resuming. Never treat skipped/cancelled as success. unavailable means this host cannot reach a person at all: take the CHALLENGE banner fallback routes and report the block instead of retrying takeover or solving it yourself.',
    parameters: {
      reason: { type: 'string', required: true, description: 'Why the human must take over (1–1000 characters).' },
      instructions: { type: 'string', description: 'Optional concise instructions for the human (up to 2000 characters).' },
    },
    output: { schema: { type: 'object', additionalProperties: false, properties: {
      outcome: { type: 'string', required: true, enum: ['done', 'skipped', 'cancelled', 'unavailable'] },
      ...effectPropertiesWithoutOutcome,
      page: { type: 'object', required: true, additionalProperties: false, properties: {
        url: { type: 'string', required: true }, title: { type: 'string', required: true },
        snapshotHint: { type: 'string', required: true }, fresh: { type: 'boolean', required: true },
      } },
    } }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (!exec.agent?.session) throw new Error('Browser takeover requires an active agent turn.')
      if (!args.reason.trim()) throw new Error('Browser takeover reason must not be empty.')
      if (args.reason.length > 1000 || (args.instructions?.length ?? 0) > 2000) throw new Error('Browser takeover reason or instructions are too long.')
      const owner = taskKey(exec)
      const opening = state.pendingPanelOpens.get(owner)
      if (opening) await opening
      const open = getLastOpen()
      const navigationUrl = open?.owner === owner && Date.now() - open.at < 10000 ? open.url : undefined
      const page = await takeovers.adopt(owner, exec.signal, navigationUrl)
      if (navigationUrl !== undefined && getLastOpen()?.owner === owner) clearLastOpen(open!.at)
      const takeoverEnded = new AbortController()
      await page.reveal?.(takeoverEnded.signal).catch(() => false)
      return takeovers.run(page, args.reason.trim(), args.instructions, exec.signal, async (pending): Promise<{ outcome: TakeoverOutcome; page: TakeoverSummary; ok: boolean; action: string; target: JsonValue; dispatch: string; next: string }> => {
        const approval = ctx.get('approval' as never) as unknown as { request(request: {
          agent: ToolRunContext['agent']; toolName: string; reason: string; displayReason: { en: string; zh: string };
          callId: ToolRunContext['callId']; signal: AbortSignal;
        }): Promise<TakeoverDecision> } | undefined
        let decision: TakeoverDecision = 'unavailable'
        try {
          if (approval) decision = await approval.request({ agent: exec.agent, toolName: TAKEOVER_TOOL, callId: exec.callId,
            reason: pending.reason, displayReason: {
              en: `Please take over the browser: ${pending.reason}. When finished, click Allow once or Confirm completion in the sidebar.${pending.instructions ? '\n' + pending.instructions : ''}`,
              zh: approvalZh(pending.reason, pending.instructions),
            }, signal: pending.controller.signal })
        } finally { pending.controller.abort() }
        // `unavailable` means no human can be reached at all; do not collapse it into a decision.
        const outcome: TakeoverOutcome = decision === 'allowed-once' ? 'done'
          : decision === 'rejected' ? 'skipped'
            : decision === 'unavailable' ? 'unavailable'
              : 'cancelled'
        const unavailable = (error: unknown): TakeoverSummary => ({ url: page.url, title: '', snapshotHint: `Live page summary unavailable: ${String(error).slice(0, 300)}. Re-read the page before continuing.`, fresh: false })
        const withReceipt = (finalOutcome: TakeoverOutcome, summary: TakeoverSummary): { outcome: TakeoverOutcome; page: TakeoverSummary; ok: boolean; action: string; target: JsonValue; dispatch: string; next: string } => ({
          ...mutationReceipt('request_takeover', { url: summary.url }, finalOutcome === 'done'),
          dispatch: finalOutcome === 'done' ? 'ok' : finalOutcome === 'unavailable' ? 'unavailable' : 'failed',
          outcome: finalOutcome,
          next: finalOutcome === 'done' ? 're-observe-and-continue' : finalOutcome === 'unavailable' ? 'use-challenge-fallbacks' : 'do-not-treat-as-success',
          page: summary,
        })
        if (exec.signal.aborted) return withReceipt('cancelled', unavailable('turn stopped'))
        pending.phase = 'summary'
        let fresh: TakeoverSummary
        try {
          if (!page.pageId.startsWith('iframe:')) {
            const browser = ctx.get('browser')!
            const session = await browser.bindPanelPage(`session-${page.owner}`, page.pageId)
            const snapshot = await browser.snapshot(session, AbortSignal.any([exec.signal, AbortSignal.timeout(5000)]))
            fresh = { url: snapshot.url, title: (snapshot.title ?? '').slice(0, 1000), snapshotHint: formatSnapshot(snapshot, {}).slice(0, 1500), fresh: true }
          } else {
            fresh = await new Promise<TakeoverSummary>((resolve, reject) => {
              const finish = (value?: TakeoverSummary, error?: unknown): void => {
                clearTimeout(timer); exec.signal.removeEventListener('abort', abort)
                if (error !== undefined) reject(error); else resolve(value!)
              }
              const abort = (): void => { finish(undefined, exec.signal.reason) }
              const timer = setTimeout(() => { finish(undefined, new Error('sidebar summary timed out')) }, 8000)
              exec.signal.addEventListener('abort', abort, { once: true })
              void pending.summary.then(value => { finish(value) })
              if (exec.signal.aborted) abort()
            })
          }
        } catch (error) { fresh = unavailable(error) }
        const finalOutcome: TakeoverOutcome = exec.signal.aborted ? 'cancelled' : outcome
        return withReceipt(finalOutcome, fresh)
      }).finally(() => takeoverEnded.abort())
    },
  })
}
