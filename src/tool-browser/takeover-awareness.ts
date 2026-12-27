/**
 * Silent, redacted human-activity awareness during a browser takeover.
 *
 * The page probe records only value-free shapes (event kind, element tag/type/role/id and
 * viewport rect); password fields and their events are skipped. After the takeover ends,
 * the notice is queued with agent.inject() so it reaches the next model step without
 * waking a new turn and without stealing focus from the page.
 * @module dsh-browser/tool-browser/takeover-awareness
 */
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-browser-human-activity': { kind: 'dsh-browser-human-activity' }
  }
}

export interface HumanActivityRect { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** One redacted page-side event shape; no value, key or text is ever included. */
export interface HumanActivityShape {
  readonly generation: number
  readonly kind: string
  readonly at?: number
  readonly tag?: string
  readonly type?: string
  readonly role?: string
  readonly id?: string
  readonly rect?: HumanActivityRect
}

export interface HumanActivitySnapshot { readonly generation: number; readonly events: readonly HumanActivityShape[] }

const shortText = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim().slice(0, max)
  return text === '' ? undefined : text
}

const finite = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined

const shapeOf = (value: unknown): HumanActivityShape | undefined => {
  if (value === null || typeof value !== 'object') return undefined
  const row = value as Record<string, unknown>
  const generation = finite(row.generation)
  const kind = shortText(row.kind, 40)
  if (generation === undefined || !Number.isSafeInteger(generation) || generation < 1 || kind === undefined) return undefined
  const type = shortText(row.type, 40)?.toLowerCase()
  if (type === 'password') return undefined
  let rect: HumanActivityRect | undefined
  if (row.rect !== null && typeof row.rect === 'object') {
    const r = row.rect as Record<string, unknown>
    const x = finite(r.x), y = finite(r.y), width = finite(r.width), height = finite(r.height)
    if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
      rect = { x: Math.round(x), y: Math.round(y), width: Math.max(0, Math.round(width)), height: Math.max(0, Math.round(height)) }
    }
  }
  return {
    generation, kind,
    ...finite(row.at) !== undefined ? { at: finite(row.at)! } : {},
    ...shortText(row.tag, 40) !== undefined ? { tag: shortText(row.tag, 40)! } : {},
    ...type !== undefined ? { type } : {},
    ...shortText(row.role, 80) !== undefined ? { role: shortText(row.role, 80)! } : {},
    ...shortText(row.id, 120) !== undefined ? { id: shortText(row.id, 120)! } : {},
    ...rect !== undefined ? { rect } : {},
  }
}

/** Validate and bound the probe's scanRoots() human-activity fields. */
export function readHumanActivitySnapshot(value: unknown): HumanActivitySnapshot | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const row = value as Record<string, unknown>
  const generation = finite(row.humanGeneration)
  if (generation === undefined || !Number.isSafeInteger(generation) || generation < 0) return undefined
  const rawEvents = Array.isArray(row.humanEvents) ? row.humanEvents.slice(-12) : []
  const events: HumanActivityShape[] = []
  for (const raw of rawEvents) {
    const event = shapeOf(raw)
    if (event !== undefined && event.generation <= generation) events.push(event)
  }
  return { generation, events }
}

/** Build the one-line safe description of one event. */
export function humanActivityShapeText(event: HumanActivityShape): string {
  const element = event.tag !== undefined
    ? `${event.tag}${event.type !== undefined ? `[type=${event.type}]` : ''}${event.id !== undefined ? `#${event.id}` : ''}`
    : 'page'
  const role = event.role !== undefined ? ` role=${event.role}` : ''
  return `${event.kind} on ${element}${role}`
}

/**
 * Produce a short notice only when the page probe observed new trusted human input.
 * @param before - snapshot taken just before the takeover request.
 * @param after - snapshot taken after it settled.
 * @returns the notice, or undefined when there was no new human activity.
 */
export function humanActivityNotice(before: HumanActivitySnapshot | undefined, after: HumanActivitySnapshot | undefined): string | undefined {
  if (before === undefined || after === undefined || after.generation <= before.generation) return undefined
  const fresh = after.events.filter(event => event.generation > before.generation).slice(-8)
  const head = `During the browser takeover, the human interacted with the page (${after.generation - before.generation} trusted input event(s) observed). No field values or keys were read.`
  if (fresh.length === 0) return `${head} The target shape was withheld (for example a password field). Re-read the page before continuing.`
  return `${head} Shapes: ${fresh.map(humanActivityShapeText).join('; ')}. This is context only; re-read the page before acting on old coordinates.`
}

/** Wrap a notice as ephemeral next-step context; agent.inject() does not wake an idle turn. */
export function humanActivityMessage(notice: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text: notice }], source: { kind: 'dsh-browser-human-activity' } })
}
