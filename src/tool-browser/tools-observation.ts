/**
 * Observation tools: snapshots, accessibility, content, scrape, screenshot, state, find, challenge.
 * @module dsh-browser/tool-browser/tools-observation
 */
import { annotationLines, clearAnnotations, drawAnnotations, type ScreenshotAnnotation } from './screenshot-annotations.ts'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import { SCREENSHOT_MAX_WIDTH, SCREENSHOT_MAX_HEIGHT, screenshotDimension, screenshotBytes, screenshotVisionEnabled, saveScreenshotImage } from './screenshot-image.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CHALLENGE_SCHEMA, challengeBanner, reportChallenge, type ChallengeReport } from './block-recovery.ts'
import { NODE_ITEM_SCHEMA, projectElement, projectNode } from './element-fields.ts'
import { assertCapability } from '../browser/types.ts'
import { assertAllowed, agentOf, taskKey, ensureSession, carrierCapabilities, type ToolScope, type ToolDefinition } from './state.ts'
import { installProbe, probe, pageOperationValue, scanProbeRoots, type ProbeRow } from './probe-client.ts'
import { rememberObservationRefs, resolveTargetRef } from './refs.ts'
import { codedError } from './errors.ts'
import { workspaceFor } from './tools-web-fetch.ts'
import { regexMatchesBounded } from './safe-regex.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { escalateHumanChallenge } from './challenge-escalation.ts'
import type { JsonValue } from './download-handoff.ts'
/**
 * Format a snapshot element list for the model.
 *
 * Coordinates are opt-in. They are only meaningful to a caller that intends to
 * click a pixel position, which means a vision pass; for the far more common case
 * of locating an element by role/label and passing a semantic target, they are the
 * bulkiest and least useful part of every line. Omitting them keeps the listing
 * readable — which is exactly what a model without image input has to work from.
 * @param snapshot - the snapshot payload.
 * @param options - `coords: true` to include each element's viewport position.
 */
export function formatSnapshot(snapshot: {
  url: string
  title?: string
  elements: readonly { ref: number; kind: string; label: string; x: number; y: number; frame?: boolean; selector?: string }[]
  truncated?: boolean
  challenge?: ChallengeReport
  blank?: boolean
  note?: string
  canvas?: boolean
}, options: { coords?: boolean } = {}): string {
  const showCoords = options.coords === true
  const lines = snapshot.elements.map(el => `[${el.ref}] ${el.kind}: ${el.label}${el.selector !== undefined && el.selector !== '' ? ` {${el.selector}}` : ''}${el.frame === true ? ' (iframe)' : ''}${showCoords ? ` (${el.x},${el.y})` : ''}`)
  const header = `URL: ${snapshot.url}${snapshot.title !== undefined ? `\nTitle: ${snapshot.title}` : ''}`
  // A blank page, a canvas page and a page with nothing interactive are three different facts, and
  // the old wording reported all of them as "no interactive elements found" — which reads as a
  // successful look. Each now says what it is and what to do next.
  const inventory = lines.length > 0 ? lines.join('\n') : '(no interactive elements found)'
  const body = snapshot.blank === true
    ? `BLANK PAGE: ${snapshot.note ?? 'nothing has been opened in this browser'}. `
      + 'Do not drive this page — open a URL first (`dsh_browser_open`).'
    : snapshot.canvas === true
      ? `CANVAS PAGE: ${snapshot.note ?? 'this page draws its interface on a canvas'}. `
        + 'The canvas itself needs `dsh_browser_screenshot` and coordinate clicks; any DOM controls outside it remain listed below.\n'
        + inventory
      : inventory
  const tail = snapshot.truncated === true ? '\n(snapshot truncated)' : ''
  const banner = challengeBanner(snapshot.challenge)
  return `${header}\n\n${body}${tail}${banner}`
}
interface SnapshotRow {
  readonly ref: number
  readonly kind: string
  readonly label: string
  readonly x: number
  readonly y: number
  readonly frame?: boolean
  readonly selector?: string
}
function snapshotIdentity(rows: readonly SnapshotRow[]): Map<string, SnapshotRow> {
  const seen = new Map<string, number>()
  const keyed = new Map<string, SnapshotRow>()
  for (const row of rows) {
    const base = row.selector !== undefined && row.selector !== ''
      ? `selector\0${row.selector}\0${row.frame === true ? 'frame' : 'top'}`
      : `label\0${row.kind}\0${row.label}\0${row.frame === true ? 'frame' : 'top'}`
    const occurrence = (seen.get(base) ?? 0) + 1
    seen.set(base, occurrence)
    keyed.set(`${base}\0${occurrence}`, row)
  }
  return keyed
}
function snapshotRowLine(row: SnapshotRow, prefix: string, coords = false): string {
  return `${prefix} [${row.ref}] ${row.kind}: ${row.label}${row.selector !== undefined && row.selector !== '' ? ` {${row.selector}}` : ''}${row.frame === true ? ' (iframe)' : ''}${coords ? ` (${row.x},${row.y})` : ''}`
}
/**
 * Compact delta between two projected snapshots. Element refs remain fresh in `added`/`changed`;
 * removed rows keep their old labels only because their refs no longer address anything.
 */
export function snapshotDiffReport(previous: { url: string; title?: string; elements: readonly SnapshotRow[] }, current: { url: string; title?: string; elements: readonly SnapshotRow[] }, options: { coords?: boolean } = {}): string {
  const before = snapshotIdentity(previous.elements)
  const after = snapshotIdentity(current.elements)
  const added: SnapshotRow[] = []
  const removed: SnapshotRow[] = []
  const changed: Array<{ before: SnapshotRow; after: SnapshotRow }> = []
  for (const [key, row] of after) {
    const old = before.get(key)
    if (old === undefined) added.push(row)
    else if (old.kind !== row.kind || old.label !== row.label || old.frame !== row.frame || (options.coords === true && (old.x !== row.x || old.y !== row.y))) changed.push({ before: old, after: row })
  }
  for (const [key, row] of before) if (!after.has(key)) removed.push(row)
  const lines = [`URL: ${current.url}${current.title !== undefined ? `\nTitle: ${current.title}` : ''}`]
  if (previous.url !== current.url) lines.push(`navigated: ${previous.url} -> ${current.url}`)
  const semanticChanged = changed.filter(({ before, after }) => before.kind !== after.kind || before.label !== after.label || before.frame !== after.frame)
  const movedOnly = changed.filter(pair => !semanticChanged.includes(pair))
  const changeLines = [
    ...added.map(row => snapshotRowLine(row, '+', options.coords === true)),
    ...removed.map(row => `- ${row.kind}: ${row.label}${row.selector !== undefined && row.selector !== '' ? ` {${row.selector}}` : ''}${row.frame === true ? ' (iframe)' : ''}`),
    ...semanticChanged.map(({ before, after }) => `${snapshotRowLine(after, '~', options.coords === true)} (was ${before.kind}: ${before.label}${options.coords === true ? ` at ${before.x},${before.y}` : ''})`),
    ...movedOnly.map(({ before, after }) => `${snapshotRowLine(after, '~', true)} (moved from ${before.x},${before.y})`),
  ]
  const limit = 60
  lines.push('', changeLines.length === 0 ? '(no interactive element changes)' : changeLines.slice(0, limit).join('\n'))
  if (changeLines.length > limit) lines.push(`(diff truncated: ${changeLines.length - limit} more changes; use a full snapshot before relying on omitted rows)`)
  return lines.join('\n')
}
/**
 * Define this module's tools for one apply.
 * @param scope - the apply's context, settings and per-apply state.
 * @returns the tool definitions, for the entry to register.
 */
type ScrapeValidationRule = 'string' | 'number' | 'boolean' | 'url'

function validScrapeType(value: unknown, rule: ScrapeValidationRule): boolean {
  if (rule === 'string') return typeof value === 'string'
  if (rule === 'number') return typeof value === 'number' || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
  if (rule === 'boolean') return typeof value === 'boolean' || value === 'true' || value === 'false'
  try { new URL(String(value)); return true } catch { return false }
}

function validateScrapeItems(items: readonly Record<string, unknown>[], required: readonly string[], rules: Record<string, ScrapeValidationRule>): Record<string, unknown> | undefined {
  const names = [...new Set([...required, ...Object.keys(rules)])]
  if (names.length === 0) return undefined
  const errors: Array<Record<string, unknown>> = []
  const coverage: Record<string, { present: number; missing: number }> = {}
  for (const name of names) coverage[name] = { present: 0, missing: 0 }
  items.forEach((item, index) => {
    for (const name of names) {
      const value = Object.prototype.hasOwnProperty.call(item, name) ? item[name] : undefined
      const present = value !== undefined && value !== null && value !== ''
      if (present) coverage[name].present++
      else coverage[name].missing++
      if (!present && required.includes(name)) errors.push({ index, field: name, reason: 'missing' })
      else if (present && rules[name] !== undefined && !validScrapeType(value, rules[name])) errors.push({ index, field: name, reason: `expected-${rules[name]}` })
    }
  })
  return { complete: errors.length === 0, coverage, errors: errors.slice(0, 5), ...errors.length > 5 ? { truncatedErrors: errors.length - 5 } : {} }
}

function snapshotCost(state: ToolScope['state'], key: string, rendered: string, full: string, diff: boolean): void {
  const cost = state.snapshotCostByTask.get(key) ?? { snapshots: 0, characters: 0, estimatedTokens: 0, diffSnapshots: 0, diffCharacters: 0, fullCharacters: 0 }
  cost.snapshots += 1
  cost.characters += rendered.length
  cost.estimatedTokens += Math.ceil(rendered.length / 4)
  if (diff) {
    cost.diffSnapshots += 1
    cost.diffCharacters += rendered.length
    cost.fullCharacters += full.length
  }
  state.snapshotCostByTask.set(key, cost)
}

const OBSERVATION_ARTIFACT_CHARS = 12_000
const OBSERVATION_INLINE_ROWS = 80

async function writeObservationArtifact(ctx: ToolScope['ctx'], exec: Parameters<ToolDefinition['execute']>[1], kind: 'snapshot' | 'a11y' | 'content' | 'scrape', text: string): Promise<{ artifactPath: string; artifactSha256: string; artifactBytes: number }> {
  const workspace = await workspaceFor(ctx, exec)
  const directory = join(workspace, '.dsh-browser', 'observations')
  await mkdir(directory, { recursive: true })
  const bytes = new TextEncoder().encode(text)
  const artifactPath = join(directory, `${kind}-${randomUUID()}.txt`)
  await writeFile(artifactPath, bytes)
  return { artifactPath, artifactBytes: bytes.length, artifactSha256: createHash('sha256').update(bytes).digest('hex') }
}

function artifactDecision(output: unknown, renderedLength: number): boolean {
  return output === 'artifact' || (output !== 'inline' && renderedLength > OBSERVATION_ARTIFACT_CHARS)
}

function artifactNote(value: { artifactPath?: unknown; artifactBytes?: unknown; omittedElements?: unknown; omittedNodes?: unknown }): string {
  if (typeof value.artifactPath !== 'string') return ''
  const omitted = Number(value.omittedElements ?? value.omittedNodes ?? 0)
  return `\n(full observation artifact: ${value.artifactPath}, ${String(value.artifactBytes ?? 0)} bytes${omitted > 0 ? `; ${omitted} rows omitted inline` : ''}; read windows with dsh_browser_read_artifact)`
}

function formatA11y(value: { url: string; title?: string; truncated?: boolean; nodes: readonly { ref: number; role: string; name: string; value?: string | null; states: string[]; depth: number; tag: string; x: number; y: number; frame?: boolean; selector?: string }[] }, options: { coords?: boolean } = {}): string {
  const showCoords = options.coords === true
  const lines = value.nodes.map(n => {
    const valuePart = n.value !== undefined && n.value !== null ? ` value="${String(n.value).slice(0, 60)}"` : ''
    const indent = ' '.repeat(Math.max(0, Math.min(8, Number(n.depth) || 0)))
    const coordsPart = showCoords ? ` (${n.x},${n.y})` : ''
    const notableStates = Array.isArray(n.states) ? n.states.filter(state => state !== 'enabled') : []
    const statePart = notableStates.length > 0 ? ` states=[${notableStates.join(',')}]` : ''
    const selectorPart = typeof n.selector === 'string' && n.selector !== '' ? ` {${n.selector}}` : ''
    return `${indent}[${n.ref}] ${n.role} "${n.name}"${valuePart}${coordsPart}${statePart}${selectorPart}${n.frame === true ? ' (iframe)' : ''}`
  })
  const header = `URL: ${value.url}${value.title !== undefined ? `\nTitle: ${value.title}` : ''}`
  return `${header}\n\n${lines.length > 0 ? lines.join('\n') : '(no accessible interactive nodes)'}${value.truncated === true ? '\n(truncated)' : ''}`
}

export function observationTools(scope: ToolScope): ToolDefinition[] {
  const { ctx, state, timeoutMs } = scope
  const tools: ToolDefinition[] = []

  tools.push(defineTool({
    name: 'dsh_browser_snapshot',
    description: 'Capture a compact interaction snapshot to obtain element refs for later actions. Prefer dsh_browser_a11y for more complete hierarchy or element states. Pass printed refs back as target.ref; use screenshot coordinates only for visually located/canvas targets.',
    parameters: {
      coords: { type: 'boolean', description: 'Also print each element\'s viewport coordinates. Off by default; only useful when a vision pass is going to click a pixel position.' },
      diff: { type: 'boolean', description: 'Render only changes since this task\'s previous snapshot in the same browser session. The first diff snapshot is a full baseline; later ones are compact.' },
      output: { type: 'string', enum: ['inline', 'artifact', 'auto'], description: 'inline prints rows; artifact writes the full rendered observation inside the task workspace; auto does that when the rendered observation is large (default auto).' },
      selector: { type: 'string', description: 'CSS selector limiting the snapshot to matching region(s), including open shadow roots and same-origin frames.' },
      ref: { type: 'json', description: 'Snapshot/a11y ref limiting the snapshot to that element subtree when it has selector evidence; mutually exclusive with selector.' },
      depth: { type: 'number', description: 'Maximum DOM depth below the scoped root. Use with selector/ref for a bounded region read.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          title: { type: 'string' },
          truncated: { type: 'boolean' },
          elements: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ref: { type: 'number', required: true },
                kind: { type: 'string', required: true },
                label: { type: 'string', required: true },
                x: { type: 'number', required: true },
                y: { type: 'number', required: true },
                frame: { type: 'boolean' },
                // The page-side script computes this for every element and the tool layer
                // passes it through. Without it in the schema, a declared
                // additionalProperties: false rejects the whole result at run time — which is
                // how this was found, on the very first real call, after a static review had
                // called the change verified.
                selector: { type: 'string' },
              },
            },
          },
          challenge: CHALLENGE_SCHEMA,
          blank: { type: 'boolean' },
          note: { type: 'string' },
          canvas: { type: 'boolean' },
          diff: { type: 'string' },
          artifactPath: { type: 'string' },
          artifactSha256: { type: 'string' },
          artifactBytes: { type: 'number' },
          omittedElements: { type: 'number' },
        },
      },
      render: (args, value) => [{ type: 'text', text: `${typeof value.diff === 'string' ? `${value.diff}${challengeBanner(value.challenge)}` : formatSnapshot(value, { coords: args.coords === true })}${artifactNote(value)}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      const session = await ensureSession(browser, state, key, agentOf(exec))
      let selector = typeof args.selector === 'string' && args.selector !== '' ? args.selector : undefined
      let scopeRootIndex: number | undefined
      if (args.ref !== undefined) {
        if (selector !== undefined) throw codedError('dsh_browser_snapshot:invalid_target: pass either selector or ref, not both', 'BROWSER_SNAPSHOT_INVALID_TARGET', 'invalid_target')
        const resolved = await resolveTargetRef(browser as never, state, key, session, { ref: args.ref }, exec.signal, 'dsh_browser_snapshot')
        if (resolved?.by !== 'css') throw codedError('dsh_browser_snapshot:invalid_ref_root: this ref has no selector evidence for subtree observation; use selector or capture a fresh snapshot/a11y', 'BROWSER_SNAPSHOT_INVALID_REF_ROOT', 'invalid_ref_root')
        selector = resolved.value
        scopeRootIndex = resolved.rootIndex
      }
      if (args.depth !== undefined && (typeof args.depth !== 'number' || !Number.isSafeInteger(args.depth) || args.depth < 0)) {
        throw codedError('dsh_browser_snapshot:invalid_depth: depth must be a non-negative integer', 'BROWSER_SNAPSHOT_INVALID_DEPTH', 'invalid_depth')
      }
      const beforeMutationGeneration = await scanProbeRoots(browser, session, exec.signal)
      const snapshot = await browser.snapshot(session, {
        ...selector !== undefined ? { selector } : {},
        ...scopeRootIndex !== undefined ? { rootIndex: scopeRootIndex } : {},
        ...typeof args.depth === 'number' ? { depth: args.depth } : {},
      }, exec.signal)
      const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, exec.signal).catch(() => undefined)
      const mutationGeneration = snapshot.blank === true || snapshot.elements.length === 0 ? undefined : await scanProbeRoots(browser, session, exec.signal)
      if (beforeMutationGeneration !== undefined && mutationGeneration !== undefined && beforeMutationGeneration !== mutationGeneration) throw new Error('stale_observation: the DOM changed while the snapshot was captured; retry dsh_browser_snapshot and use the fresh refs')
      await escalateHumanChallenge(browser, state, key, snapshot.challenge)
      const projected = {
        url: snapshot.url,
        ...snapshot.title !== undefined ? { title: snapshot.title } : {},
        elements: snapshot.elements.map(el => projectElement(el)),
      }
      rememberObservationRefs(state, key, session, projected.url, 'snapshot', snapshot.elements, epoch, undefined, mutationGeneration)
      let humanGeneration: number | undefined
      if (snapshot.blank !== true) try {
          await installProbe(browser, session, exec.signal)
          const summary = await probe<{ humanGeneration?: number }>(browser, session, 'summary', [], exec.signal)
          humanGeneration = Number(summary.humanGeneration) || 0
      } catch {
        // Diffing remains available on carriers that cannot install the page probe; the warning
        // simply cannot be generated there. Snapshot observation itself must not fail for it.
      }
      const baselineKey = `${key}\0${String(session)}`
      const previous = state.snapshotBaselines.get(baselineKey) as { url: string; title?: string; elements: readonly SnapshotRow[]; humanGeneration?: number } | undefined
      let diff: string | undefined
      if (args.diff === true && previous !== undefined) {
        diff = snapshotDiffReport(previous, projected, { coords: args.coords === true })
        if (previous.humanGeneration !== undefined && humanGeneration !== undefined && previous.humanGeneration !== humanGeneration) diff += '\n(human input observed since the previous snapshot; verify the current state before acting on unchanged elements)'
      }
      if (!state.snapshotBaselines.has(baselineKey) && state.snapshotBaselines.size >= 64) {
        const oldest = state.snapshotBaselines.keys().next()
        if (!oldest.done) state.snapshotBaselines.delete(oldest.value)
      }
      state.snapshotBaselines.set(baselineKey, { ...projected, humanGeneration })
      const challenge = snapshot.challenge !== undefined ? reportChallenge(snapshot.challenge, snapshot.url) : undefined
      const displayed = {
        ...projected,
        truncated: snapshot.truncated,
        ...snapshot.blank !== undefined ? { blank: snapshot.blank } : {},
        ...snapshot.note !== undefined ? { note: snapshot.note } : {},
        ...snapshot.canvas !== undefined ? { canvas: snapshot.canvas } : {},
        ...challenge !== undefined ? { challenge } : {},
      }
      const fullText = formatSnapshot(displayed, { coords: args.coords === true })
      const rendered = diff !== undefined ? `${diff}${challengeBanner(challenge)}` : fullText
      const artifact = artifactDecision(args.output, rendered.length) ? await writeObservationArtifact(ctx, exec, 'snapshot', rendered) : undefined
      const inlineElements = artifact === undefined ? projected.elements : projected.elements.slice(0, OBSERVATION_INLINE_ROWS)
      const inlineValue = {
        ...displayed,
        elements: inlineElements,
        ...diff !== undefined ? { diff } : {},
        ...artifact !== undefined ? { ...artifact, omittedElements: Math.max(0, projected.elements.length - inlineElements.length) } : {},
      }
      const inlineText = diff !== undefined
        ? `${rendered}${artifactNote(inlineValue)}`
        : `${formatSnapshot(inlineValue, { coords: args.coords === true })}${artifactNote(inlineValue)}`
      snapshotCost(state, key, inlineText, fullText, diff !== undefined)
      return inlineValue
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_a11y',
    description: 'Read a bounded accessibility tree of interactive nodes with role (button/link/textbox/checkbox/…), accessible name, value, and states (enabled/checked/expanded/…). Prefer this over dsh_browser_snapshot to understand structure and find the right element; pass returned refs directly as target.ref; pass one back as ref to narrow a later tree to its subtree. Reaches same-origin iframes and open shadow roots; cross-origin frames and closed shadow roots stay opaque.',
    parameters: {
      includeHidden: { type: 'boolean', description: 'Include hidden elements (default false).' },
      maxNodes: { type: 'number', description: 'Maximum nodes (default 150, range 10-5000).' },
      selector: { type: 'string', description: 'CSS selector limiting the tree to matching region(s). Use this on large dynamic pages instead of reading the whole firehose.' },
      ref: { type: 'json', description: 'Snapshot/a11y ref limiting the tree to that element subtree when it has selector evidence; mutually exclusive with selector.' },
      coords: { type: 'boolean', description: 'Include each element\'s viewport coordinates. Off by default: a semantic target needs no coordinates, and they are pure noise unless a vision pass is going to click a pixel position.' },
      output: { type: 'string', enum: ['inline', 'artifact', 'auto'], description: 'inline prints nodes; artifact writes the full rendered tree inside the task workspace; auto does that when the rendered tree is large (default auto).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          title: { type: 'string' },
          count: { type: 'number', required: true },
          total: { type: 'number' },
          truncated: { type: 'boolean' },
          artifactPath: { type: 'string' },
          artifactSha256: { type: 'string' },
          artifactBytes: { type: 'number' },
          omittedNodes: { type: 'number' },
          nodes: {
            type: 'array',
            required: true,
            // Same shared table as the node projection.
            items: NODE_ITEM_SCHEMA,
          },
        },
      },
      render: (args, value) => [{ type: 'text', text: `${formatA11y(value as never, { coords: args.coords === true })}${artifactNote(value)}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, exec.signal).catch(() => undefined)
      let selector = typeof args.selector === 'string' && args.selector !== '' ? args.selector : undefined
      let scopeRootIndex: number | undefined
      if (args.ref !== undefined) {
        if (selector !== undefined) throw codedError('dsh_browser_a11y:invalid_target: pass either selector or ref, not both', 'BROWSER_A11Y_INVALID_TARGET', 'invalid_target')
        const resolved = await resolveTargetRef(browser as never, state, taskKey(exec), session, { ref: args.ref }, exec.signal, 'dsh_browser_a11y')
        if (resolved?.by !== 'css') throw codedError('dsh_browser_a11y:invalid_ref_root: this ref has no selector evidence for subtree observation; use selector or capture a fresh snapshot/a11y', 'BROWSER_A11Y_INVALID_REF_ROOT', 'invalid_ref_root')
        selector = resolved.value
        scopeRootIndex = resolved.rootIndex
      }
      const beforeMutationGeneration = await scanProbeRoots(browser, session, exec.signal)
      const result = await browser.a11y(session, {
        ...args.includeHidden === true ? { includeHidden: true } : {},
        ...args.maxNodes !== undefined ? { maxNodes: args.maxNodes } : {},
        ...selector !== undefined ? { selector } : {},
        ...scopeRootIndex !== undefined ? { rootIndex: scopeRootIndex } : {},
      }, exec.signal)
      const projectedNodes = result.nodes.map(n => projectNode(n)) as never
      const mutationGeneration = result.nodes.length === 0 ? undefined : await scanProbeRoots(browser, session, exec.signal)
      if (beforeMutationGeneration !== undefined && mutationGeneration !== undefined && beforeMutationGeneration !== mutationGeneration) throw new Error('stale_observation: the DOM changed while a11y was captured; retry dsh_browser_a11y and use the fresh refs')
      rememberObservationRefs(state, taskKey(exec), session, result.url, 'a11y', result.nodes, epoch, undefined, mutationGeneration)
      const rendered = formatA11y({ url: result.url, ...result.title !== undefined ? { title: result.title } : {}, truncated: result.truncated, nodes: projectedNodes as never }, { coords: args.coords === true })
      const artifact = artifactDecision(args.output, rendered.length) ? await writeObservationArtifact(ctx, exec, 'a11y', rendered) : undefined
      const nodes = artifact === undefined ? projectedNodes : (projectedNodes as unknown[]).slice(0, OBSERVATION_INLINE_ROWS) as never
      return {
        url: result.url,
        ...result.title !== undefined ? { title: result.title } : {},
        count: result.count,
        truncated: result.truncated,
        // The projection drops `value: null` (the schema declares a string, and the contract is
        // that an absent value means "not applicable"), so the run-time shape and the inferred
        // type differ by exactly that. The field table is what keeps the schema and the
        // projection in agreement; this assertion is the type-level echo of that.
        // The projection and the schema are now generated from one field table, so the shape
        // they agree on is guaranteed at run time. TypeScript cannot see that agreement — it
        // infers the output type from the schema object and compares it against the provider's
        // interface, which describes the provider's internal shape rather than the contract
        // (`value` nullable internally, absent on the wire; `selector` required by the
        // interface, optional in the inferred schema). The assertion bridges that last gap; the
        // test that walks every registered tool is what checks the agreement for real.
        nodes,
        ...artifact !== undefined ? { ...artifact, omittedNodes: Math.max(0, result.nodes.length - (nodes as unknown[]).length) } : {},
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_challenge',
    description: 'Check whether the current page is a bot wall: a human verification (CAPTCHA, slider, press-and-hold, Cloudflare Turnstile), a "Just a moment" interstitial, an access-denied/429 refusal, or a network (IP) block. Returns the kind, what to do (recovery: takeover | wait | retry | environment) and public fallback routes (site API, search results, archives). Never solve or retry a human verification: call dsh_browser_request_takeover. A blocked page (403, access denied, bot wall) is not the end of the task: try other pages of the site, its JSON/API endpoints or sitemap, search results, or archived/reader copies first, keep each value tied to its source, and report a blocker only once those routes are exhausted while delivering everything found.',
    parameters: {},
    output: {
      schema: CHALLENGE_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.blocked ? challengeBanner(value).trimStart() : 'No challenge or block detected.',
      }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const challenge = await browser.detectChallenge(session, exec.signal)
      const tabs = await browser.listTabs(session).catch(() => [])
      return reportChallenge(challenge, tabs.find(tab => tab.active)?.url ?? '')
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_content',
    description: 'Fetch the current shared-browser page content in a chosen format: html (raw DOM), markdown (structured reading), txt (plain text), or json. Optionally scope to a CSS selector and cap the length. Use this to read page content, not to interact.',
    parameters: {
      format: { type: 'string', required: true, enum: ['html', 'markdown', 'txt', 'json'], description: 'Output format.' },
      selector: { type: 'string', description: 'CSS selector limiting the fetch to one region (e.g. #main).' },
      maxChars: { type: 'number', description: 'Maximum characters of returned content.' },
      output: { type: 'string', enum: ['inline', 'artifact', 'auto'], description: 'inline prints the bounded content; artifact writes it inside the task workspace with a short preview; auto artifacts large content (default auto).' },
      timeoutMs: { type: 'number', description: 'Evaluation timeout in ms (default 30000).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          content: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
          artifactPath: { type: 'string' },
          artifactSha256: { type: 'string' },
          artifactBytes: { type: 'number' },
          omittedChars: { type: 'number' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.content + (value.truncated ? `\n(content truncated — narrow it with selector= or raise maxChars)` : '') + (typeof value.artifactPath === 'string' ? `\n(full bounded content artifact: ${value.artifactPath}, ${String(value.artifactBytes ?? 0)} bytes)` : '') }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const result = await browser.content(session, {
        format: args.format,
        ...args.selector !== undefined ? { selector: args.selector } : {},
        ...args.maxChars !== undefined ? { maxChars: args.maxChars } : {},
        ...args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {},
      }, exec.signal)
      const useArtifact = artifactDecision(args.output, result.content.length)
      if (!useArtifact) return { content: result.content, truncated: result.truncated }
      const artifact = await writeObservationArtifact(ctx, exec, 'content', result.content)
      const previewChars = 4_000
      return {
        content: result.content.slice(0, previewChars),
        truncated: result.truncated || result.content.length > previewChars,
        ...artifact,
        omittedChars: Math.max(0, result.content.length - previewChars),
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_scrape',
    description: 'Extract structured data from a page: give the container CSS selector (item) and a field map (name -> selector, optionally selector@attr to take an attribute; a@href yields the absolute URL). Returns one object per item. Static CSS queries only — no arbitrary code runs — so it is safe on any page. Use for list pages (search results, cards, tables) instead of hand-writing dsh_browser_execute.',
    parameters: {
      item: { type: 'string', required: true, description: 'CSS selector of each result container (e.g. "div.card").' },
      fields: {
        type: 'object',
        required: true,
        additionalProperties: true,
        description: 'Field map: name -> selector[@attr] (e.g. {"title": "h3", "url": "a@href"}).',
      },
      timeoutMs: { type: 'number', description: 'Wait budget for the item selector in ms (default 5000).' },
      offset: { type: 'number', description: 'Number of matching containers to skip before extracting (default 0).' },
      limit: { type: 'number', description: 'Maximum containers to extract in this call (default/cap 500).' },
      required: { type: 'array', items: { type: 'string' }, description: 'Field names that must be present and non-empty in every extracted item.' },
      validate: { type: 'object', additionalProperties: true, description: 'Optional field type expectations: field -> string, number, boolean, or url. Validation reports coverage and the first errors without discarding partial extraction.' },
      output: { type: 'string', enum: ['inline', 'artifact', 'auto'], description: 'inline prints extracted items; artifact writes full extracted JSON inside the task workspace with only leading items inline; auto artifacts large extractions (default auto).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          count: { type: 'number', required: true },
          total: { type: 'number' },
          items: {
            type: 'array',
            required: true,
            items: { type: 'object', additionalProperties: true },
          },
          validation: { type: 'object', additionalProperties: true },
          artifactPath: { type: 'string' },
          artifactSha256: { type: 'string' },
          artifactBytes: { type: 'number' },
          omittedItems: { type: 'number' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        // Compact, unlike the pretty-printed form this used to emit: two-space indentation
        // carries no information a model can use and cost 13.7% of a measured 39,559-character
        // result. The count leads so the caller can tell a short list from a capped one.
        text: `${value.count} item(s)${typeof value.total === 'number' && value.total !== value.count ? ` of ${value.total}` : ''}:\n${JSON.stringify(value.items)}${typeof value.omittedItems === 'number' && value.omittedItems > 0 ? `\n(${value.omittedItems} item(s) omitted inline)` : ''}${typeof value.artifactPath === 'string' ? `\n(full extraction artifact: ${value.artifactPath}, ${String(value.artifactBytes ?? 0)} bytes; read windows with dsh_browser_read_artifact)` : ''}${value.validation !== undefined ? `\nvalidation: ${(value.validation as { complete?: boolean }).complete === true ? 'complete' : 'incomplete'} ${JSON.stringify((value.validation as { coverage?: unknown }).coverage)}${JSON.stringify((value.validation as { errors?: unknown[] }).errors ?? [])}` : ''}`,
      }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_scrape', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const fields = (args.fields ?? {}) as Record<string, string>
      const result = await browser.scrape(session, {
        item: args.item,
        fields: Object.entries(fields).map(([name, selector]) => ({ name, selector })),
        ...args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {},
        ...args.offset !== undefined ? { offset: args.offset } : {},
        ...args.limit !== undefined ? { limit: args.limit } : {},
      }, exec.signal)
      const items = result.items.map(it => ({ ...it })) as Record<string, unknown>[]
      const validation = validateScrapeItems(
        items,
        Array.isArray(args.required) ? args.required.filter((name): name is string => typeof name === 'string') : [],
        Object.fromEntries(Object.entries((args.validate ?? {}) as Record<string, unknown>).map(([name, rule]) => {
          if (!['string', 'number', 'boolean', 'url'].includes(String(rule))) throw new Error(`dsh_browser_scrape: validate.${name} must be string, number, boolean, or url`)
          return [name, rule as ScrapeValidationRule]
        })),
      )
      const base = { count: result.count, total: result.total ?? result.count, items: items as never, ...validation !== undefined ? { validation: validation as never } : {} }
      const renderedItems = JSON.stringify(items)
      if (!artifactDecision(args.output, renderedItems.length)) return base
      const artifact = await writeObservationArtifact(ctx, exec, 'scrape', JSON.stringify({ count: result.count, total: result.total ?? result.count, items, validation }, null, 2))
      const inlineItems = items.slice(0, 20)
      return { ...base, items: inlineItems as never, ...artifact, omittedItems: Math.max(0, items.length - inlineItems.length) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_read_artifact',
    description: 'Read a window of a text artifact previously written inside this task workspace, using offsetChars/maxChars instead of loading the whole file. Use after snapshot/a11y/content/scrape/network/fetch returns an artifactPath when the inline preview was truncated. This is for text, markdown, JSON, HAR-like or captured body artifacts; it does not execute artifact contents.',
    parameters: {
      path: { type: 'string', required: true, description: 'Artifact path returned by a browser tool, absolute inside the task workspace or relative to it.' },
      offsetChars: { type: 'number', description: '0-based character offset into the artifact (default 0).' },
      maxChars: { type: 'number', description: 'Window size in characters (default 12000, max 50000).' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', required: true }, offsetChars: { type: 'number', required: true }, totalChars: { type: 'number', required: true },
          content: { type: 'string', required: true }, truncated: { type: 'boolean', required: true }, nextOffsetChars: { type: 'number' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `${String(value.content)}${value.truncated === true ? `
(artifact window truncated at ${String(value.offsetChars)}+${String(value.content.length)} of ${String(value.totalChars)} chars; continue with offsetChars=${String(value.nextOffsetChars)})` : ''}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_read_artifact', taskKey(exec))
      const workspaceInput = resolve(await workspaceFor(ctx, exec))
      const workspace = await realpath(workspaceInput)
      const raw = String(args.path ?? '')
      if (raw === '') throw codedError('dsh_browser_read_artifact:invalid_path: path is empty', 'BROWSER_ARTIFACT_PATH_INVALID', 'invalid_path')
      const resolved = resolve(raw.startsWith('/') ? raw : join(workspace, raw))
      if (resolved !== workspace && !resolved.startsWith(workspace + sep) && resolved !== workspaceInput && !resolved.startsWith(workspaceInput + sep)) {
        throw codedError('dsh_browser_read_artifact:path_outside_workspace: artifact path must stay inside the task workspace', 'BROWSER_ARTIFACT_PATH_OUTSIDE_WORKSPACE', 'path_outside_workspace')
      }
      const offset = Math.max(0, Math.floor(Number(args.offsetChars ?? 0)))
      const limit = Math.max(200, Math.min(Math.floor(Number(args.maxChars ?? 12_000)), 50_000))
      let realTarget = ''
      try { realTarget = await realpath(resolved) } catch { realTarget = '' }
      if (realTarget === '' || (realTarget !== workspace && !realTarget.startsWith(workspace + sep))) {
        throw codedError('dsh_browser_read_artifact:path_outside_workspace: artifact path must stay inside the task workspace', 'BROWSER_ARTIFACT_PATH_OUTSIDE_WORKSPACE', 'path_outside_workspace')
      }
      let text = ''
      try { text = await readFile(realTarget, 'utf8') } catch (error) {
        throw codedError(`dsh_browser_read_artifact:invalid_file: cannot read artifact (${error instanceof Error ? error.message : String(error)})`, 'BROWSER_ARTIFACT_READ_FAILED', 'invalid_file')
      }
      const content = text.slice(offset, offset + limit)
      const next = offset + content.length
      return {
        path: resolved, offsetChars: offset, totalChars: text.length, content,
        truncated: next < text.length, ...next < text.length ? { nextOffsetChars: next } : {},
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_screenshot',
    description: 'Capture a visual screenshot for visual verification or elements missing from the accessibility tree. Use snapshot/a11y refs for normal actions; screenshot coordinates are only for canvas/visual targets. PNG default, JPEG where supported; images are downscaled to at most 1280x960 and limited to 4 MiB. Web iframe screenshots are unavailable. Never solve CAPTCHAs automatically; request human takeover instead.',
    parameters: {
      fullPage: { type: 'boolean', description: 'Capture the full scrollable page instead of the viewport (default false).' },
      savePath: { type: 'string', description: 'Absolute file path to also save the image to. Must resolve inside the configured downloadDir (default: the system Downloads folder, localized names such as ~/下载 included); an existing file is never overwritten.' },
      format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format (default png; jpeg needs the self-hosted browser or an installed Chrome/Edge; the desktop sidebar returns PNG because the Electron CDP JPEG encoder hangs).' },
      quality: { type: 'number', description: 'JPEG quality 1-100 (default 80); ignored for PNG.' },
      maxWidth: { type: 'number', description: 'Downscale to fit within this width (aspect preserved).' },
      maxHeight: { type: 'number', description: 'Downscale to fit within this height (aspect preserved).' },
      annotate: { type: 'boolean', description: 'Draw numbered boxes on the visible interactive elements (open shadow roots and same-origin iframes included) for this capture only, and return them as elements: [{ id, x, y, role, label }] with x/y the centre in viewport CSS pixels (what click {x, y} takes). Viewport only; not with fullPage.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          bytes: { type: 'number', required: true, description: 'Encoded screenshot byte count.' },
          attachment: {
            type: 'object', additionalProperties: false,
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: { type: 'string', required: true },
              bytes: { type: 'number', required: true },
              width: { type: 'number', required: true },
              height: { type: 'number', required: true },
            },
          },
          width: { type: 'number', description: 'Pixel width of the returned image, when the capture was measured (present with maxWidth/maxHeight).' },
          height: { type: 'number', description: 'Pixel height of the returned image, when the capture was measured.' },
          path: { type: 'string', description: 'The file path the screenshot was saved to, when savePath was given.' },
          elements: {
            type: 'array',
            description: 'The numbered elements drawn on an annotated screenshot.',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                id: { type: 'number', required: true },
                x: { type: 'number', required: true },
                y: { type: 'number', required: true },
                role: { type: 'string', required: true },
                label: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: [`Screenshot captured (${Math.round(value.bytes / 1024)} KiB${value.width !== undefined && value.height !== undefined ? `, ${value.width}x${value.height}` : ''})${value.path !== undefined ? ` saved to ${value.path}` : ''}.`, ...value.elements === undefined ? [] : [`${value.elements.length} annotated element(s):`, ...annotationLines(value.elements as ScreenshotAnnotation[])]].join('\n') },
        ...value.attachment === undefined ? [] : [{ type: 'image' as const, attachment: value.attachment as ImageBlock['attachment'] }],
      ],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      await state.pendingPanelOpens.get(key)
      const existing = state.authority.sessionFor(key)
      assertCapability(carrierCapabilities(browser, state, key), 'screenshot',
        'Web 侧栏暂不支持截图：iframe 无法被网页静默截图 (panel surface unavailable). Use the CDP-backed DSH desktop sidebar with a connected desktop bridge for screenshots.')
      if (args.annotate === true && args.fullPage === true) throw new Error('annotate marks the viewport; drop fullPage or annotate')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const vision = await screenshotVisionEnabled(ctx, exec, exec.signal)
      const maxWidth = screenshotDimension(args.maxWidth, SCREENSHOT_MAX_WIDTH)
      const maxHeight = screenshotDimension(args.maxHeight, SCREENSHOT_MAX_HEIGHT)
      const elements = args.annotate === true ? await drawAnnotations(browser, session, exec.signal) : undefined
      const shot = await browser.screenshot(session, {
        ...args.fullPage === true ? { fullPage: true } : {},
        ...args.savePath !== undefined ? { savePath: args.savePath } : {},
        ...args.format !== undefined ? { format: args.format } : {},
        ...args.quality !== undefined ? { quality: args.quality } : {},
        maxWidth,
        maxHeight,
      }, exec.signal).finally(() => elements !== undefined ? clearAnnotations(browser, session) : undefined)
      exec.signal?.throwIfAborted()
      const image = screenshotBytes(shot.dataUrl)
      const attachment = vision ? await saveScreenshotImage(ctx, image, maxWidth, maxHeight) : undefined
      exec.signal?.throwIfAborted()
      return {
        bytes: image.data.length,
        ...attachment === undefined ? {} : { attachment },
        ...shot.path !== undefined ? { path: shot.path } : {},
        ...shot.width !== undefined ? { width: shot.width } : {},
        ...shot.height !== undefined ? { height: shot.height } : {},
        ...elements !== undefined ? { elements: elements.map(row => ({ ...row })) } : {},
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_find',
    description: 'Search the current accessibility tree by text or regular expression and return matching nodes with refs, roles, names, states and nearby context. Use the returned refs directly as action targets; coordinates are only secondary visual evidence. Prefer this over reading a whole large a11y tree when the target text or pattern is already known.',
    parameters: {
      text: { type: 'string', description: 'Case-insensitive substring to find in accessible names/values. Pass exactly one of text or regex.' },
      regex: { type: 'string', description: 'JavaScript regular-expression source matched case-insensitively against accessible names/values, for example "^zip|postal". Pass exactly one of text or regex.' },
      maxResults: { type: 'number', description: 'Maximum matches (default 5, capped at 50).' },
      all: { type: 'boolean', description: 'Compatibility form: return up to 50 matches when maxResults is omitted.' },
      selector: { type: 'string', description: 'CSS selector limiting the search to matching region(s), useful on large pages.' },
      includeHidden: { type: 'boolean', description: 'Include hidden elements (default false).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { count: { type: 'number', required: true }, truncated: { type: 'boolean' }, hits: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true } } },
      render: (_args, value) => {
        const hits = value.hits as Array<{ ref?: unknown; role?: unknown; name?: unknown; context?: unknown; x?: unknown; y?: unknown }>
        if (hits.length === 0) return [{ type: 'text', text: 'No accessibility-tree match. Broaden the text/regex or inspect dsh_browser_a11y.' }]
        return [{ type: 'text', text: [`${hits.length} accessibility hit(s):`, ...hits.map(hit => `  [${String(hit.ref ?? 0)}] ${String(hit.role ?? 'node')} "${String(hit.name ?? '')}" — ${String(hit.context ?? '')} @ ${String(hit.x)},${String(hit.y)}`)].join('\n') + (value.truncated === true ? '\n(truncated; use selector/maxResults or narrow the search)' : '') }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const hasText = typeof args.text === 'string' && args.text !== ''
      const hasRegex = typeof args.regex === 'string' && args.regex !== ''
      if (hasText === hasRegex) throw new Error('dsh_browser_find: pass exactly one of text or regex')
      let matcher: ((value: string) => boolean) | undefined
      let regexSource: string | undefined
      if (hasText) {
        const needle = String(args.text).toLowerCase()
        matcher = value => value.toLowerCase().includes(needle)
      } else {
        try { new RegExp(String(args.regex), 'i') } catch (error) { throw codedError(`dsh_browser_find:invalid_regex: ${error instanceof Error ? error.message : String(error)}`, 'BROWSER_FIND_INVALID_REGEX', 'invalid_regex') }
        regexSource = String(args.regex)
      }
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, exec.signal).catch(() => undefined)
      const requestedResults = Number(args.maxResults ?? (args.all === true ? 50 : 5))
      const maxResults = Number.isFinite(requestedResults) ? Math.max(1, Math.min(50, Math.floor(requestedResults))) : 5
      const beforeMutationGeneration = await scanProbeRoots(browser, session, exec.signal)
      const result = await browser.a11y(session, {
        ...args.includeHidden === true ? { includeHidden: true } : {},
        maxNodes: 5000,
        ...typeof args.selector === 'string' && args.selector !== '' ? { selector: args.selector } : {},
      }, exec.signal)
      const contextFor = (index: number): string => {
        const node = result.nodes[index]
        const ancestors: string[] = []
        let depth = Number(node.depth)
        for (let cursor = index - 1; cursor >= 0 && ancestors.length < 2; cursor -= 1) {
          const candidate = result.nodes[cursor]
          if (Number(candidate.depth) < depth) {
            ancestors.unshift(String(candidate.name ?? candidate.role ?? ''))
            depth = Number(candidate.depth)
          }
        }
        const sibling = result.nodes.slice(index + 1).find(candidate => Number(candidate.depth) === Number(node.depth) && String(candidate.name ?? '') !== '')
        return [...ancestors.filter(Boolean), ...sibling !== undefined ? [`near "${String(sibling.name).slice(0, 40)}"`] : []].filter(Boolean).join(' › ').slice(0, 120)
      }
      const searchables = result.nodes.map(node => [node.name, node.value].filter(value => typeof value === 'string').join(' '))
      let matches: boolean[]
      if (regexSource !== undefined) {
        try { matches = await regexMatchesBounded(regexSource, searchables) } catch (error) {
          throw codedError(`dsh_browser_find:invalid_regex: ${error instanceof Error ? error.message : String(error)}`, 'BROWSER_FIND_INVALID_REGEX', 'invalid_regex')
        }
      } else matches = searchables.map(value => matcher?.(value) === true)
      const hits = []
      let totalMatches = 0
      for (let index = 0; index < result.nodes.length; index += 1) {
        const node = result.nodes[index]
        if (matches[index] !== true) continue
        totalMatches += 1
        if (hits.length >= maxResults) continue
        hits.push({
          ref: node.ref,
          role: node.role,
          name: node.name,
          ...node.value !== undefined && node.value !== null ? { value: String(node.value).slice(0, 80) } : {},
          states: [...node.states],
          x: node.x,
          y: node.y,
          ...node.selector !== undefined && node.selector !== '' ? { selector: node.selector } : {},
          ...node.frame === true ? { frame: true } : {},
          context: contextFor(index),
        })
      }
      const cited = new Set(hits.map(hit => hit.ref))
      const mutationGeneration = result.nodes.length === 0 ? undefined : await scanProbeRoots(browser, session, exec.signal)
      if (beforeMutationGeneration !== undefined && mutationGeneration !== undefined && beforeMutationGeneration !== mutationGeneration) throw new Error('stale_observation: the DOM changed while find searched the page; retry dsh_browser_find and use the fresh refs')
      rememberObservationRefs(state, taskKey(exec), session, result.url, 'a11y', result.nodes, epoch, cited, mutationGeneration)
      return { count: hits.length, ...(result.truncated === true || totalMatches > hits.length ? { truncated: true } : {}), hits }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_checkout_evidence',
    description: 'Read-only checkout evidence pack. Classifies the visible page as checkout/payment/challenge/not_checkout and returns exact origin, merchant host, visible total lines, payment/checkout control positions, payment-field kinds, risk signals and evidence. It never reads field values, fills payment data, clicks, submits, or executes payment. Use it before asking a human to evaluate or explicitly authorize a transaction.',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          status: { type: 'string', required: true }, exactOrigin: { type: 'string', required: true }, merchant: { type: 'string', required: true }, title: { type: 'string', required: true },
          totals: { type: 'array', items: { type: 'string' }, required: true },
          cardFields: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          paymentButtons: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          checkoutButtons: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          riskSignals: { type: 'array', items: { type: 'string' }, required: true }, evidence: { type: 'array', items: { type: 'string' }, required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: [
        `checkout evidence: ${String(value.status)} at ${String(value.exactOrigin)}`,
        ...(Array.isArray(value.totals) && value.totals.length > 0 ? [`totals: ${value.totals.join(' | ')}`] : []),
        ...(Array.isArray(value.cardFields) && value.cardFields.length > 0 ? [`payment fields: ${value.cardFields.map(row => `${String(row.kind)}@${String(row.x)},${String(row.y)}`).join(' | ')}`] : []),
        ...(Array.isArray(value.paymentButtons) && value.paymentButtons.length > 0 ? [`payment controls: ${value.paymentButtons.map(row => `${String(row.label)}@${String(row.x)},${String(row.y)}`).join(' | ')}`] : []),
        ...(Array.isArray(value.checkoutButtons) && value.checkoutButtons.length > 0 ? [`checkout controls: ${value.checkoutButtons.map(row => `${String(row.label)}@${String(row.x)},${String(row.y)}`).join(' | ')}`] : []),
        ...(Array.isArray(value.riskSignals) && value.riskSignals.length > 0 ? [`risk: ${value.riskSignals.join('; ')}`] : []),
        ...(Array.isArray(value.evidence) && value.evidence.length > 0 ? [`evidence: ${value.evidence.join('; ')}`] : []),
      ].join('\n') }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      await installProbe(browser, session, exec.signal)
      if (browser.pageEpoch === undefined) throw new Error('dsh_browser_checkout_evidence: the carrier could not verify the exact page origin; refusing checkout evidence')
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const before = await browser.pageEpoch(session, exec.signal).catch(() => undefined)
        const report = await probe<{ status: string; exactOrigin: string; merchant: string; title: string; totals: string[]; cardFields: Record<string, JsonValue>[]; paymentButtons: Record<string, JsonValue>[]; checkoutButtons: Record<string, JsonValue>[]; riskSignals: string[]; evidence: string[] }>(browser, session, 'checkoutEvidence', [], exec.signal)
        const after = await browser.pageEpoch(session, exec.signal).catch(() => undefined)
        if (before !== undefined && after !== undefined && before.frameId === after.frameId && before.loaderId === after.loaderId && before.url === after.url) {
          const url = new URL(after.url)
          return { ...report, exactOrigin: url.origin, merchant: url.hostname }
        }
      }
      throw new Error('dsh_browser_checkout_evidence: the page navigated while evidence was being read; refusing to mix merchants')
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_login_status',
    description: 'Read the visible sign-in surface without filling, submitting, or exposing any credential value. Classifies the page as authenticated, form, provider, code, challenge, user_control, rejected, failed, locked, or unknown when evidence supports it; returns the positions/descriptions of username, password, provider, and verification-code controls plus short evidence. Use it before requesting takeover or using a saved login, not as proof by itself.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true },
          usernameField: { type: 'json' },
          passwordField: { type: 'json' },
          providerButtons: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          codeFields: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          evidence: { type: 'array', items: { type: 'string' }, required: true },
          exactOrigin: { type: 'string', required: true },
        },
      },
      render: (_args, value) => {
        const parts = [`login status: ${String(value.status)} at ${String(value.exactOrigin)}`]
        if (value.passwordField) parts.push('password field visible')
        if (value.usernameField) parts.push('username field visible')
        if (Array.isArray(value.providerButtons) && value.providerButtons.length > 0) parts.push(`${value.providerButtons.length} provider button(s)`)
        if (Array.isArray(value.codeFields) && value.codeFields.length > 0) parts.push(`${value.codeFields.length} verification-code field(s)`)
        if (Array.isArray(value.evidence) && value.evidence.length > 0) parts.push(`evidence: ${value.evidence.join('; ')}`)
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      await installProbe(browser, session, exec.signal)
      return await probe<{ status: string; codeFields: Record<string, JsonValue>[]; evidence: string[]; exactOrigin: string; providerButtons: Record<string, JsonValue>[]; usernameField?: JsonValue; passwordField?: JsonValue }>(browser, session, 'loginStatus', [], exec.signal)
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_locate',
    description: 'Read-only semantic element location. Describe a visible control or text carrier in natural language; returns status, confidence, candidate refs and coordinates/descriptions without clicking or changing the page. Use it to evaluate whether a visual/semantic fallback is viable; ambiguous or not_visible means do not act.',
    parameters: {
      description: { type: 'string', required: true, description: 'Visible description of the element to locate.' },
      limit: { type: 'number', description: 'Maximum candidates to return (default 5, capped at 10).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        status: { type: 'string', required: true }, confidence: { type: 'number', required: true },
        candidates: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
        evidence: { type: 'array', items: { type: 'string' }, required: true },
      } },
      render: (_args, value) => [{ type: 'text', text: `${String(value.status)} (${String(value.confidence)}): ${(value.candidates as Array<{ref?: unknown; described?: unknown}>).map(c => `[${String(c.ref)}] ${String(c.described ?? "")}`).join("; ") || "0 candidate(s)"}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_locate', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      await installProbe(browser, session, exec.signal)
      const result = await probe<{ status?: string; confidence?: number; candidates?: ProbeRow[]; evidence?: unknown[] }>(browser, session, 'locate', [args.description, args.limit ?? 5], exec.signal)
      const candidates = (result.candidates ?? []).map((candidate, index) => ({ ...candidate, ref: index + 1 }) as ProbeRow & { ref: number })
      const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, exec.signal).catch(() => undefined)
      let url = epoch?.url ?? ''
      if (url === '') try { url = String(await pageOperationValue(browser, session, { operation: 'url' }, exec.signal)).replace(/^"|"$/g, '') } catch { url = '' }
      if (url !== '') rememberObservationRefs(state, taskKey(exec), session, url, 'snapshot', candidates.map(candidate => ({ ref: Number(candidate.ref), kind: 'control', label: String(candidate.targetText ?? '') })), epoch)
      return { status: String(result.status ?? 'not_visible'), confidence: Number(result.confidence ?? 0), candidates: candidates as never, evidence: (result.evidence ?? []) as string[] }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_state',
    description: 'One compact answer to "what is on screen": URL, title, load state, requests still in flight and how long the page has been quiet, plus the counts of inputs/buttons/links, scroll position, the viewport size and device pixel ratio, current selection and the first 400 characters of visible text. Use it before a full snapshot when you only need to know where you are, and after an action to see whether the page moved at all.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          summary: { type: 'object', additionalProperties: true, required: true },
          evidence: { type: 'object', additionalProperties: true, required: true },
          snapshotCost: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => {
        const row = value.summary as ProbeRow
        const lines = [
          `${String(row.url)}`,
          `${String(row.title)}`,
          `${String(row.readyState)}, ${String(row.pending)} in flight${Number(row.longPollPending) > 0 ? `, ${String(row.longPollPending)} long-poll ignored` : ``}, quiet ${String(row.quietMs)}ms`,
          Number(row.humanGeneration) > 0 ? `human input generation ${String(row.humanGeneration)} (${String(row.humanKind || 'event')}, ${String(row.humanMs)}ms ago); re-read before assuming agent state` : 'no trusted human input observed',
          `${String(row.inputs)} input(s), ${String(row.buttons)} button(s), ${String(row.links)} link(s), scroll ${String(row.scrollY)}`,
          `viewport ${String(row.vpWidth)}×${String(row.vpHeight)} @${String(row.dpr)} (window ${String(row.winWidth)}×${String(row.winHeight)})`,
          row.selection ? `selection: ${String(row.selection)}` : 'no selection',
          String(row.text ?? ''),
        ]
        const cost = value.snapshotCost as { snapshots?: number; characters?: number; estimatedTokens?: number; diffCharacters?: number; fullCharacters?: number } | undefined
        if (cost !== undefined) lines.push(`snapshot cost: ${String(cost.snapshots)} observation(s), ${String(cost.characters)} chars, ~${String(cost.estimatedTokens)} tokens`)
        if (cost !== undefined && Number(cost.diffCharacters) > 0) lines.push(`diff output avoided ~${Math.max(0, Math.ceil((Number(cost.fullCharacters) - Number(cost.diffCharacters)) / 4))} tokens vs full snapshots`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      const session = await ensureSession(browser, state, key, agentOf(exec))
      await installProbe(browser, session, exec.signal)
      const summary = await probe<ProbeRow>(browser, session, 'summary', [], exec.signal)
      const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, exec.signal).catch(() => undefined)
      const humanGeneration = Number(summary.humanGeneration ?? 0)
      const previousHumanGeneration = state.humanGenerationByTask.get(key)
      state.humanGenerationByTask.set(key, humanGeneration)
      const evidence = {
        url: String(summary.url ?? ''),
        title: String(summary.title ?? ''),
        generation: epoch?.loaderId ?? null,
        dom: {
          refs: { inputs: Number(summary.inputs ?? 0), buttons: Number(summary.buttons ?? 0), links: Number(summary.links ?? 0) },
          counts: { inputs: Number(summary.inputs ?? 0), buttons: Number(summary.buttons ?? 0), links: Number(summary.links ?? 0) },
        },
        visual: { width: Number(summary.vpWidth ?? 0), height: Number(summary.vpHeight ?? 0), dpr: Number(summary.dpr ?? 1) },
        network: { inFlight: Number(summary.pending ?? 0), longPollPending: Number(summary.longPollPending ?? 0), quietMs: Number(summary.quietMs ?? 0) },
        humanInput: {
          generation: humanGeneration,
          changedSinceBaseline: previousHumanGeneration !== undefined && previousHumanGeneration !== humanGeneration,
        },
        evidenceRefs: [],
      }
      const cost = state.snapshotCostByTask.get(key)
      return { summary, evidence, ...cost !== undefined ? { snapshotCost: { ...cost } } : {} }
    },
  }))
  return tools
}
