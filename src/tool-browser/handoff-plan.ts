/**
 * Pure planning half of dsh_browser_handoff (issue #503 option B).
 * Kept free of DSH imports so it can be unit-tested without the host workspace.
 * @module dsh-browser/tool-browser/handoff-plan
 */

import { sameSessionOwner } from '../browser/session-owner.ts'

/** Carriers a handoff may target (the explicit, visible external ones). */
export const HANDOFF_CARRIERS = ['chrome', 'edge', 'electron'] as const
export type HandoffCarrier = typeof HANDOFF_CARRIERS[number]

/**
 * The handoff tool is opt-in (issue #503 review): only an explicit `true` turns it on,
 * everything else — undefined, false, a malformed value — stays off.
 */
export function handoffEnabled(allowHandoff: unknown): boolean {
  return allowHandoff === true
}

/**
 * Said in every tool result that actually switched carriers: the maintainer asked for the
 * cross-carrier state boundary to be stated honestly, to the model as well as in the UX.
 * Carriers do not share cookies or in-progress form state; the page starts a fresh session.
 */
export const HANDOFF_FRESH_SESSION_NOTE = "The target carrier opened this URL in its own profile: a fresh session — cookies, logins and in-progress form state from the previous carrier are not shared. The human may need to sign in there again before finishing the verification."

/** Same-carrier handoff: no switch happened, nothing fresh to disclose. */
export const HANDOFF_SAME_CARRIER_NOTE = 'The target carrier was already the active browser.channel, so no switch happened; the page was opened in that same carrier.'

export interface HandoffInput {
  readonly owner: string
  readonly channel: string
  readonly carrier: unknown
  readonly url?: unknown
  readonly reason: unknown
  readonly last?: { readonly owner?: string; readonly url: string }
}

export interface HandoffPlan {
  readonly carrier: HandoffCarrier
  readonly url: string
  readonly handedOff: boolean
  readonly previousChannel: string
}

/** Validate the request and decide whether a carrier switch is needed. */
export function planHandoff(input: HandoffInput): HandoffPlan {
  if (typeof input.reason !== 'string' || input.reason.trim() === '') throw new Error('dsh_browser_handoff: reason must not be empty.')
  if (input.reason.length > 1000) throw new Error('dsh_browser_handoff: reason is too long.')
  if (typeof input.carrier !== 'string' || !(HANDOFF_CARRIERS as readonly string[]).includes(input.carrier)) {
    throw new Error(`dsh_browser_handoff: carrier must be one of ${HANDOFF_CARRIERS.join(', ')}.`)
  }
  const fromArgs = typeof input.url === 'string' && input.url !== '' ? input.url : undefined
  const fromLast = input.last !== undefined && input.last.owner !== undefined && sameSessionOwner(input.last.owner, input.owner) && input.last.url !== '' ? input.last.url : undefined
  const url = fromArgs ?? fromLast
  if (url === undefined) throw new Error('dsh_browser_handoff: pass the url to hand off (no page was opened by this task).')
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new Error(`dsh_browser_handoff: invalid url ${url}`) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('dsh_browser_handoff: only http(s) urls can be handed off.')
  const carrier = input.carrier as HandoffCarrier
  return { carrier, url, handedOff: input.channel !== carrier, previousChannel: input.channel }
}
