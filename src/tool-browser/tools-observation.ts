/**
 * Observation tools: snapshots, accessibility, content, scrape, screenshot, state, find, challenge.
 * @module dsh-browser/tool-browser/tools-observation
 */
import { annotationLines, clearAnnotations, drawAnnotations, type ScreenshotAnnotation } from './screenshot-annotations.ts'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import { SCREENSHOT_MAX_WIDTH, SCREENSHOT_MAX_HEIGHT, screenshotDimension, screenshotBytes, screenshotVisionEnabled, saveScreenshotImage } from './screenshot-image.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CHALLENGE_SCHEMA, challengeBanner, reportChallenge } from './block-recovery.ts'
import { formatA11y, formatSnapshot, snapshotDiffReport, type SnapshotRow } from './observation-format.ts'
import { pruneA11yNodes, pruneSnapshotElements } from './observation-prune.ts'
import type { BrowserOmittedRegion } from '../browser/types.ts'

// The output schema infers plain mutable rows with `position` as a string; the provider's
// readonly typed regions are the same data in a stricter shape. Project once here.
function projectOmittedRegions(regions: readonly BrowserOmittedRegion[]): { region: string; count: number; position?: string }[] {
  return regions.map(entry => ({ region: entry.region, count: entry.count, ...entry.position !== undefined ? { position: entry.position as string } : {} }))
}
import { NODE_ITEM_SCHEMA, projectElement, projectNode } from './element-fields.ts'
import { assertCapability } from '../browser/types.ts'
import { assertAllowed, agentOf, taskKey, ensureSession, carrierCapabilities, type ToolScope, type ToolDefinition } from './state.ts'
import { installProbe, probe, type ProbeRow } from './probe-client.ts'
import { rememberObservationRefs, resolveTargetRef } from './refs.ts'
import { codedError } from './errors.ts'
import { workspaceFor } from './tools-web-fetch.ts'
import { regexMatchesBounded } from './safe-regex.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { escalateHumanChallenge } from './challenge-escalation.ts'
import { semanticFind } from './tools-find-semantic.ts'
import type { JsonValue } from './download-handoff.ts'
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

async function writeObservationArtifact(ctx: ToolScope['ctx'], exec: Parameters<ToolDefinition['execute']>[1], kind: 'snapshot' | 'a11y' | 'content' | 'scrape' | 'find', text: string): Promise<{ artifactPath: string; artifactSha256: string; artifactBytes: number }> {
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
  return `\n(full observation artifact: ${value.artifactPath}, ${String(value.artifactBytes ?? 0)} bytes${omitted > 0 ? `; ${omitted} rows omitted inline` : ''}; read with host file tools)`
}

function formatFindHits(hits: Array<{ ref?: unknown; role?: unknown; name?: unknown; context?: unknown; x?: unknown; y?: unknown }>, truncated: boolean): string {
  return [`${hits.length} accessibility hit(s):`, ...hits.map(hit => `  [${String(hit.ref ?? 0)}] ${String(hit.role ?? 'node')} "${String(hit.name ?? '')}" — ${String(hit.context ?? '')} @ ${String(hit.x)},${String(hit.y)}`)].join('\n') + (truncated ? '\n(truncated; use selector/maxResults or narrow the search)' : '')
}


export function observationTools(scope: ToolScope): ToolDefinition[] {
  const { ctx, state, timeoutMs } = scope
  const tools: ToolDefinition[] = []

  tools.push(defineTool({
    name: 'dsh_browser_snapshot',
    description: 'Capture a compact interaction snapshot to obtain element refs for later actions. Prefer dsh_browser_a11y for more complete hierarchy or element states. Pass printed refs back as target.ref. Refs belong to the snapshot that produced them: navigation or DOM mutation invalidates them, so capture a new snapshot or use the state.refs returned by the last action before acting. Use screenshot coordinates only for visually located/canvas targets.',
    parameters: {
      coords: { type: 'boolean', description: 'Also print each element\'s viewport coordinates. Off by default; only useful when a vision pass is going to click a pixel position.' },
      diff: { type: 'boolean', description: 'Render only changes since this task\'s previous snapshot in the same browser session. The first diff snapshot is a full baseline; later ones are compact. Diff observations always use and return the unpruned page state.' },
      output: { type: 'string', enum: ['inline', 'artifact', 'auto'], description: 'inline prints rows; artifact writes the full rendered observation inside the task workspace; auto does that when the rendered observation is large (default auto).' },
      selector: { type: 'string', description: 'CSS selector limiting the snapshot to matching region(s), including open shadow roots and same-origin frames.' },
      ref: { type: 'json', description: 'Snapshot/a11y ref limiting the snapshot to that element subtree when it has selector evidence; mutually exclusive with selector.' },
      depth: { type: 'number', description: 'Maximum DOM depth below the scoped root. Use with selector/ref for a bounded region read.' },
      viewportOnly: { type: 'boolean', description: 'Return only elements intersecting the current viewport (default false).' },
      selectors: { type: 'boolean', description: 'Print positional selector chains inline. Off by default: selectors stay available for actions either way, and printing them costs 80-150 characters per row.' },
      query: { type: 'string', description: 'Optional task-scoped dynamic pruning query (Prune4Web-style). Keeps matching controls plus active dialog/combobox context while preserving original refs. Automatically falls back to the full static snapshot if nothing matches (e.g. icon-only or synonym labels). Ignored when diff is true.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          title: { type: 'string' },
          truncated: { type: 'boolean' },
          layoutEpoch: { type: 'number', description: 'Layout generation these viewport coordinates belong to. Pass it back as layoutEpoch with coordinate-based click/drag/pointer calls; a resize, scroll or reflow after this snapshot makes those stale coordinates fail closed.' },
          omittedRegions: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { region: { type: 'string', required: true }, count: { type: 'number', required: true }, position: { type: 'string' } } } },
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
                // The page-side script computes this for every element and the tool layer passes it
                // through; without it in the schema additionalProperties: false rejects the whole result.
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
      render: (args, value) => [{ type: 'text', text: `${typeof value.diff === 'string' ? `${value.diff}${challengeBanner(value.challenge)}` : formatSnapshot(value, { coords: args.coords === true, selectors: args.selectors === true })}${typeof value.note === 'string' && value.note !== '' && value.blank !== true && value.canvas !== true ? `\n(${value.note})` : ''}${artifactNote(value)}` }],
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
      const snapshot = await browser.snapshot(session, {
        ...selector !== undefined ? { selector } : {},
        ...scopeRootIndex !== undefined ? { rootIndex: scopeRootIndex } : {},
        ...typeof args.depth === 'number' ? { depth: args.depth } : {},
        ...args.viewportOnly === true ? { viewportOnly: true } : {},
      }, exec.signal)
      const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, exec.signal).catch(() => undefined)
      let layoutEpoch: number | undefined = typeof snapshot.layoutEpoch === 'number' && Number.isFinite(snapshot.layoutEpoch)
        ? snapshot.layoutEpoch : undefined
      await escalateHumanChallenge(browser, state, key, snapshot.challenge)
      const queryText = typeof args.query === 'string' && args.query.trim() !== '' ? args.query : undefined
      const pruned = queryText !== undefined && args.diff !== true ? pruneSnapshotElements(snapshot.elements, queryText) : undefined
      const selectedElements = pruned !== undefined ? pruned.items : snapshot.elements
      const fullProjected = {
        url: snapshot.url,
        ...snapshot.title !== undefined ? { title: snapshot.title } : {},
        ...layoutEpoch !== undefined ? { layoutEpoch } : {},
        elements: snapshot.elements.map(el => projectElement(el)),
      }
      const projected = {
        ...fullProjected,
        elements: selectedElements.map(el => projectElement(el)),
      }
      rememberObservationRefs(state, key, session, projected.url, 'snapshot', snapshot.elements, epoch, pruned?.cited, snapshot.mutationGeneration)
      let humanGeneration: number | undefined
      if (snapshot.blank !== true) try {
          await installProbe(browser, session, exec.signal)
          const summary = await probe<{ humanGeneration?: number; layoutEpoch?: number }>(browser, session, 'summary', [], exec.signal)
          humanGeneration = Number(summary.humanGeneration) || 0
          if (layoutEpoch === undefined && typeof summary.layoutEpoch === 'number' && Number.isFinite(summary.layoutEpoch)) layoutEpoch = summary.layoutEpoch
      } catch {
        // Diffing remains available on carriers that cannot install the page probe; the warning
        // simply cannot be generated there. Snapshot observation itself must not fail for it.
      }
      if (layoutEpoch !== undefined && fullProjected.layoutEpoch === undefined) Object.assign(fullProjected, { layoutEpoch })
      const baselineKey = `${key}\0${String(session)}`
      const previous = state.snapshotBaselines.get(baselineKey) as { url: string; title?: string; elements: readonly SnapshotRow[]; humanGeneration?: number; layoutEpoch?: number } | undefined
      let diff: string | undefined
      if (args.diff === true && previous !== undefined) {
        diff = snapshotDiffReport(previous, fullProjected, { coords: args.coords === true, selectors: args.selectors === true })
        if (previous.humanGeneration !== undefined && humanGeneration !== undefined && previous.humanGeneration !== humanGeneration) diff += '\n(human input observed since the previous snapshot; verify the current state before acting on unchanged elements)'
        if (previous.layoutEpoch !== undefined && layoutEpoch !== undefined && previous.layoutEpoch !== layoutEpoch) diff += '\n(layout changed since the previous snapshot; coordinates from that snapshot are stale — re-observe with coords)'
        if (layoutEpoch !== undefined) diff += `\nLayout epoch: ${layoutEpoch}`
      }
      if (!state.snapshotBaselines.has(baselineKey) && state.snapshotBaselines.size >= 64) {
        const oldest = state.snapshotBaselines.keys().next()
        if (!oldest.done) state.snapshotBaselines.delete(oldest.value)
      }
      state.snapshotBaselines.set(baselineKey, { ...fullProjected, humanGeneration })
      const challenge = snapshot.challenge !== undefined ? reportChallenge(snapshot.challenge, snapshot.url) : undefined
      const mergedNote = [snapshot.note, pruned?.note].filter((entry): entry is string => typeof entry === 'string' && entry !== '').join('; ')
      const displayed = {
        ...projected,
        truncated: snapshot.truncated,
        ...layoutEpoch !== undefined ? { layoutEpoch } : {},
        ...snapshot.omittedRegions !== undefined ? { omittedRegions: projectOmittedRegions(snapshot.omittedRegions) } : {},
        ...snapshot.blank !== undefined ? { blank: snapshot.blank } : {},
        ...mergedNote !== '' ? { note: mergedNote } : {},
        ...snapshot.canvas !== undefined ? { canvas: snapshot.canvas } : {},
        ...challenge !== undefined ? { challenge } : {},
      }
      const fullText = formatSnapshot(displayed, { coords: args.coords === true, selectors: args.selectors === true })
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
        : `${formatSnapshot(inlineValue, { coords: args.coords === true, selectors: args.selectors === true })}${artifactNote(inlineValue)}`
      snapshotCost(state, key, inlineText, fullText, diff !== undefined)
      return inlineValue
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_a11y',
    description: 'Read a bounded accessibility tree (role, name, value, states) of interactive nodes. Prefer over dsh_browser_snapshot for page structure; pass returned refs as target.ref or as ref to scope to a subtree. Traverses same-origin iframes and open shadow roots; cross-origin frames and closed shadow roots stay opaque.',
    parameters: {
      includeHidden: { type: 'boolean', description: 'Include hidden elements (default false).' },
      maxNodes: { type: 'number', description: 'Maximum nodes (default 150, range 10-5000).' },
      depth: { type: 'number', description: 'Maximum depth below the scoped root, matching dsh_browser_snapshot. Use with selector/ref for a bounded region read.' },
      selector: { type: 'string', description: 'CSS selector limiting the tree to matching region(s). Use this on large dynamic pages instead of reading the whole firehose.' },
      ref: { type: 'json', description: 'Snapshot/a11y ref limiting the tree to that element subtree when it has selector evidence; mutually exclusive with selector.' },
      coords: { type: 'boolean', description: 'Include each element\'s viewport coordinates. Off by default: a ref or role target needs no coordinates, and they are pure noise unless a vision pass is going to click a pixel position.' },
      output: { type: 'string', enum: ['inline', 'artifact', 'auto'], description: 'inline prints nodes; artifact writes the full rendered tree inside the task workspace; auto does that when the rendered tree is large (default auto).' },
      viewportOnly: { type: 'boolean', description: 'Return only nodes intersecting the current viewport (default false).' },
      selectors: { type: 'boolean', description: 'Print positional selector chains inline. Off by default: selectors stay available for actions either way, and printing them costs 80-150 characters per row.' },
      query: { type: 'string', description: 'Optional task-scoped dynamic pruning query (Prune4Web-style). Keeps matching nodes plus active dialog/combobox context while preserving original refs. Automatically falls back to the full static tree if nothing matches (e.g. icon-only or synonym labels).' },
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
          note: { type: 'string' },
          omittedRegions: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { region: { type: 'string', required: true }, count: { type: 'number', required: true }, position: { type: 'string' } } } },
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
      render: (args, value) => [{ type: 'text', text: `${formatA11y(value as never, { coords: args.coords === true, selectors: args.selectors === true })}${typeof value.note === 'string' && value.note !== '' ? `\n(${value.note})` : ''}${artifactNote(value)}` }],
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
      if (args.depth !== undefined && (typeof args.depth !== 'number' || !Number.isSafeInteger(args.depth) || args.depth < 0)) throw codedError('dsh_browser_a11y:invalid_depth: depth must be a non-negative integer', 'BROWSER_A11Y_INVALID_DEPTH', 'invalid_depth')
      const result = await browser.a11y(session, {
        ...args.includeHidden === true ? { includeHidden: true } : {},
        ...args.maxNodes !== undefined ? { maxNodes: args.maxNodes } : {},
        ...selector !== undefined ? { selector } : {},
        ...scopeRootIndex !== undefined ? { rootIndex: scopeRootIndex } : {},
        ...typeof args.depth === 'number' ? { depth: args.depth } : {},
        ...args.viewportOnly === true ? { viewportOnly: true } : {},
      }, exec.signal)
      const queryText = typeof args.query === 'string' && args.query.trim() !== '' ? args.query : undefined
      const pruned = queryText !== undefined ? pruneA11yNodes(result.nodes, queryText) : undefined
      const selectedNodes = pruned !== undefined ? pruned.items : result.nodes
      const projectedNodes = selectedNodes.map(n => projectNode(n)) as never
      rememberObservationRefs(state, taskKey(exec), session, result.url, 'a11y', result.nodes, epoch, pruned?.cited, result.mutationGeneration)
      const rendered = formatA11y({ url: result.url, ...result.title !== undefined ? { title: result.title } : {}, truncated: result.truncated, ...result.omittedRegions !== undefined ? { omittedRegions: projectOmittedRegions(result.omittedRegions) } : {}, nodes: projectedNodes as never }, { coords: args.coords === true, selectors: args.selectors === true })
      const artifact = artifactDecision(args.output, rendered.length) ? await writeObservationArtifact(ctx, exec, 'a11y', rendered) : undefined
      const nodes = artifact === undefined ? projectedNodes : (projectedNodes as unknown[]).slice(0, OBSERVATION_INLINE_ROWS) as never
      return {
        url: result.url,
        ...result.title !== undefined ? { title: result.title } : {},
        count: selectedNodes.length,
        ...pruned !== undefined && pruned.pruned ? { total: result.count } : {},
        truncated: result.truncated,
        ...pruned?.note !== undefined ? { note: pruned.note } : {},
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
        ...result.omittedRegions !== undefined ? { omittedRegions: projectOmittedRegions(result.omittedRegions) } : {},
        ...artifact !== undefined ? { ...artifact, omittedNodes: Math.max(0, selectedNodes.length - (nodes as unknown[]).length) } : {},
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_challenge',
    description: 'Check whether the current page is a bot wall: human verification (CAPTCHA, slider, Turnstile), a "Just a moment" interstitial, access-denied/429, or a network block. Returns the kind, the recovery (takeover | wait | retry | environment) and public fallback routes. Never solve a human verification: call dsh_browser_request_takeover; if the browser is not visible to the human, call dsh_browser_handoff first to move the page to a visible carrier (chrome/edge/electron). A blocked page is not the end of the task: try the site\'s JSON/API endpoints or sitemap, search results, or archived copies first, keep each value tied to its source, and report a blocker only once those routes are exhausted.',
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
    description: 'Fetch the current page content in a chosen format: html (raw DOM), markdown (structured reading), txt (plain text), or json. Optionally scope to a CSS selector and cap the length. Use this to read page content, not to interact.',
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
    description: 'Extract structured items using container CSS selector (item) and field map (name -> selector or selector@attr; a@href resolves absolute URLs). Returns one object per item. Static CSS only, no page JS. Prefer over custom scripts for lists, cards, and tables.',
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
      scrollCollect: {
        type: 'object',
        additionalProperties: true,
        description: 'Virtualized / infinite-scroll collection: extract the mounted slice, scroll ~80% of the container/viewport, deduplicate items, and repeat until maxItems, maxScrolls, or the list end. Use for virtualized feeds and tables where only part of the list is mounted in the DOM. Unlike a plain scrape this SCROLLS the page, so it is a visible mutation and never runs concurrently with other actions.',
        properties: {
          maxItems: { type: 'number', description: 'Stop after this many unique items (default unlimited, cap 5000).' },
          maxScrolls: { type: 'number', description: 'Stop after this many scroll steps (default 40).' },
          container: { type: 'string', description: 'CSS selector of the scrollable container; default the document/window.' },
          dedupeBy: { type: 'json', description: 'Field name or array of field names identifying an item for deduplication; default the canonical JSON of all extracted fields.' },
          settleMs: { type: 'number', description: 'Settle wait after each scroll for virtualizer/network hydration in ms (default 250).' },
        },
      },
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
          scrollsPerformed: { type: 'number' },
          reachedEnd: { type: 'boolean' },
          deduplicatedCount: { type: 'number' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        // Compact, unlike the pretty-printed form this used to emit: two-space indentation
        // carries no information a model can use and cost 13.7% of a measured 39,559-character
        // result. The count leads so the caller can tell a short list from a capped one.
        text: `${value.count} item(s)${typeof value.total === 'number' && value.total !== value.count ? ` of ${value.total}` : ''}${typeof value.scrollsPerformed === 'number' ? ` collected over ${value.scrollsPerformed} scroll(s)${value.reachedEnd === true ? ' (list end reached)' : ''}, ${String(value.deduplicatedCount ?? 0)} duplicate(s) dropped` : ''}:\n${JSON.stringify(value.items)}${typeof value.omittedItems === 'number' && value.omittedItems > 0 ? `\n(${value.omittedItems} item(s) omitted inline)` : ''}${typeof value.artifactPath === 'string' ? `\n(full extraction artifact: ${value.artifactPath}, ${String(value.artifactBytes ?? 0)} bytes; read with host file tools)` : ''}${value.validation !== undefined ? `\nvalidation: ${(value.validation as { complete?: boolean }).complete === true ? 'complete' : 'incomplete'} ${JSON.stringify((value.validation as { coverage?: unknown }).coverage)}${JSON.stringify((value.validation as { errors?: unknown[] }).errors ?? [])}` : ''}`,
      }],
    },
    timeoutMs,
    isConcurrencySafe: args => (args as { scrollCollect?: unknown }).scrollCollect === undefined,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_scrape', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const fields = (args.fields ?? {}) as Record<string, string>
      const scrollCollect = args.scrollCollect as { maxItems?: unknown; maxScrolls?: unknown; container?: unknown; dedupeBy?: unknown; settleMs?: unknown } | undefined
      if (scrollCollect !== undefined) {
        if (typeof scrollCollect !== 'object' || scrollCollect === null) throw new Error('dsh_browser_scrape: scrollCollect must be an object')
        if (scrollCollect.dedupeBy !== undefined && typeof scrollCollect.dedupeBy !== 'string' && !(Array.isArray(scrollCollect.dedupeBy) && scrollCollect.dedupeBy.every(f => typeof f === 'string'))) throw new Error('dsh_browser_scrape: scrollCollect.dedupeBy must be a field name or an array of field names')
      }
      const result = await browser.scrape(session, {
        item: args.item,
        fields: Object.entries(fields).map(([name, selector]) => ({ name, selector })),
        ...args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {},
        ...args.offset !== undefined ? { offset: args.offset } : {},
        ...args.limit !== undefined ? { limit: args.limit } : {},
        ...scrollCollect !== undefined ? { scrollCollect: {
          ...typeof scrollCollect.maxItems === 'number' ? { maxItems: scrollCollect.maxItems } : {},
          ...typeof scrollCollect.maxScrolls === 'number' ? { maxScrolls: scrollCollect.maxScrolls } : {},
          ...typeof scrollCollect.container === 'string' ? { container: scrollCollect.container } : {},
          ...scrollCollect.dedupeBy !== undefined ? { dedupeBy: scrollCollect.dedupeBy as string | string[] } : {},
          ...typeof scrollCollect.settleMs === 'number' ? { settleMs: scrollCollect.settleMs } : {},
        } } : {},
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
      const base = { count: result.count, total: result.total ?? result.count, items: items as never, ...validation !== undefined ? { validation: validation as never } : {}, ...typeof result.scrollsPerformed === 'number' ? { scrollsPerformed: result.scrollsPerformed } : {}, ...typeof result.reachedEnd === 'boolean' ? { reachedEnd: result.reachedEnd } : {}, ...typeof result.deduplicatedCount === 'number' ? { deduplicatedCount: result.deduplicatedCount } : {} }
      const renderedItems = JSON.stringify(items)
      if (!artifactDecision(args.output, renderedItems.length)) return base
      const artifact = await writeObservationArtifact(ctx, exec, 'scrape', JSON.stringify({ count: result.count, total: result.total ?? result.count, items, validation }, null, 2))
      const inlineItems = items.slice(0, 20)
      return { ...base, items: inlineItems as never, ...artifact, omittedItems: Math.max(0, items.length - inlineItems.length) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_screenshot',
    description: 'Capture a screenshot (PNG/JPEG, max 1280x960, 4 MiB) for visual checks or canvas/non-a11y targets; use snapshot/a11y refs for normal actions. Unavailable on Web iframe. Never solve CAPTCHAs automatically; request human takeover instead.',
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
          viewportWidth: { type: 'number', description: 'CSS-pixel width of the layout viewport the screenshot came from, when measured.' },
          viewportHeight: { type: 'number', description: 'CSS-pixel height of that viewport.' },
          coordinateScale: {
            type: 'object', additionalProperties: false,
            description: 'Multiply screenshot bitmap pixel coordinates by x and y to get the viewport CSS coordinates dsh_browser_click takes.',
            properties: { x: { type: 'number', required: true }, y: { type: 'number', required: true } },
          },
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
        { type: 'text', text: [`Screenshot captured (${Math.round(value.bytes / 1024)} KiB${value.width !== undefined && value.height !== undefined ? `, ${value.width}x${value.height}` : ''})${value.path !== undefined ? ` saved to ${value.path}` : ''}.`, ...value.coordinateScale === undefined ? [] : [`Image is ${String(value.width)}x${String(value.height)} bitmap pixels for a ${String(value.viewportWidth)}x${String(value.viewportHeight)} CSS viewport. Multiply screenshot pixel coordinates by ${value.coordinateScale.x} (x) and ${value.coordinateScale.y} (y) for click x/y; annotated element x/y values are already CSS coordinates.`], ...value.elements === undefined ? [] : [`${value.elements.length} annotated element(s):`, ...annotationLines(value.elements as ScreenshotAnnotation[])]].join('\n') },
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
      const viewportWidth = shot.viewportWidth
      const viewportHeight = shot.viewportHeight
      const coordinateScale = args.fullPage !== true && viewportWidth !== undefined && viewportHeight !== undefined
        && typeof shot.width === 'number' && shot.width > 0 && typeof shot.height === 'number' && shot.height > 0
        ? { x: Math.round((viewportWidth / shot.width) * 10_000) / 10_000, y: Math.round((viewportHeight / shot.height) * 10_000) / 10_000 }
        : undefined
      const attachment = vision ? await saveScreenshotImage(ctx, image, maxWidth, maxHeight) : undefined
      exec.signal?.throwIfAborted()
      return {
        bytes: image.data.length,
        ...attachment === undefined ? {} : { attachment },
        ...shot.path !== undefined ? { path: shot.path } : {},
        ...shot.width !== undefined ? { width: shot.width } : {},
        ...shot.height !== undefined ? { height: shot.height } : {},
        ...viewportWidth !== undefined ? { viewportWidth } : {},
        ...viewportHeight !== undefined ? { viewportHeight } : {},
        ...coordinateScale === undefined ? {} : { coordinateScale },
        ...elements !== undefined ? { elements: elements.map(row => ({ ...row })) } : {},
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_find',
    description: 'Find visible page elements or accessibility nodes. mode text/regex searches the accessibility tree and returns matching nodes with refs, roles, names, states and nearby context; mode semantic locates a visible control from a natural-language description with confidence and candidates. Use returned refs directly as action targets. Prefer this over reading a whole large a11y tree when the target text, pattern, or visual description is already known.',
    parameters: {
      mode: { type: 'string', enum: ['text', 'regex', 'semantic'], description: 'Lookup mode: accessibility text search (default), regex search, or semantic natural-language visible-control location.' },
      text: { type: 'string', description: 'Case-insensitive substring to find in accessible names/values. In mode regex, this is the pattern source when no separate regex string is passed.' },
      regex: { type: 'json', description: 'JavaScript regular-expression source matched case-insensitively against accessible names/values, for example "^zip|postal". Compatibility form regex:true treats text as the pattern.' },
      description: { type: 'string', description: 'For mode semantic, a visible natural-language description of the control or text carrier to locate.' },
      limit: { type: 'number', description: 'For mode semantic, maximum candidates to return (default 5, capped at 10).' },
      maxResults: { type: 'number', description: 'Maximum text/regex matches (default 5, capped at 50).' },
      all: { type: 'boolean', description: 'Compatibility form: return up to 50 matches when maxResults is omitted.' },
      selector: { type: 'string', description: 'CSS selector limiting the search to matching region(s), useful on large pages.' },
      includeHidden: { type: 'boolean', description: 'Include hidden elements (default false).' },
      output: { type: 'string', enum: ['inline', 'artifact', 'auto'], description: 'inline prints hits; artifact writes the full rendered result inside the task workspace; auto does that when the rendered result is large (default auto).' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, properties: { count: { type: 'number', required: true }, truncated: { type: 'boolean' }, hits: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true }, status: { type: 'string' }, confidence: { type: 'number' }, candidates: { type: 'array', items: { type: 'object', additionalProperties: true } }, evidence: { type: 'array', items: { type: 'string' } }, artifactPath: { type: 'string' }, artifactSha256: { type: 'string' }, artifactBytes: { type: 'number' } } },
      render: (_args, value) => {
        if (typeof value.status === 'string') {
          const candidates = (value.candidates ?? []) as Array<{ ref?: unknown; described?: unknown; targetText?: unknown; name?: unknown }>
          return [{ type: 'text', text: `${String(value.status)} (${String(value.confidence ?? 0)}): ${candidates.map(candidate => `[${String(candidate.ref)}] ${String(candidate.described ?? candidate.targetText ?? candidate.name ?? '')}`).join('; ') || '0 candidate(s)'}` }]
        }
        const hits = value.hits as Array<{ ref?: unknown; role?: unknown; name?: unknown; context?: unknown; x?: unknown; y?: unknown }>
        if (hits.length === 0) return [{ type: 'text', text: 'No accessibility-tree match. Broaden the text/regex or inspect dsh_browser_a11y.' + artifactNote(value) }]
        if (typeof value.artifactPath === 'string') return [{ type: 'text', text: `${hits.length} accessibility hit(s).` + artifactNote(value) }]
        return [{ type: 'text', text: formatFindHits(hits, value.truncated === true) }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const semantic = args.mode === 'semantic' || (args.mode === undefined && typeof args.description === 'string' && args.description !== '')
      if (semantic) return semanticFind(browser, state, args, exec)
      const hasText = typeof args.text === 'string' && args.text !== ''
      const regexText = typeof args.regex === 'string' && args.regex !== '' ? args.regex : undefined
      const regexCompatibilityFlag = args.regex === true
      let matcher: ((value: string) => boolean) | undefined
      let regexSource: string | undefined
      if (args.mode === 'text') {
        if (regexText !== undefined || regexCompatibilityFlag || !hasText) throw new Error('dsh_browser_find: mode text needs text and does not take regex')
        const needle = String(args.text).toLowerCase()
        matcher = value => value.toLowerCase().includes(needle)
      } else if (regexCompatibilityFlag) {
        if (!hasText || regexText !== undefined) throw new Error('dsh_browser_find: regex:true compatibility needs text as the pattern and no separate regex source')
        regexSource = String(args.text)
      } else if (args.mode === 'regex') {
        if (hasText && regexText !== undefined) throw new Error('dsh_browser_find: pass exactly one of text or regex')
        if (!hasText && regexText === undefined) throw new Error('dsh_browser_find: mode regex needs a regex string, or text as the pattern')
        regexSource = regexText ?? String(args.text)
      } else if (regexText !== undefined) {
        if (hasText) throw new Error('dsh_browser_find: pass exactly one of text or regex')
        regexSource = regexText
      } else {
        if (!hasText) throw new Error('dsh_browser_find: pass exactly one of text or regex')
        const needle = String(args.text).toLowerCase()
        matcher = value => value.toLowerCase().includes(needle)
      }
      if (regexSource !== undefined) try { new RegExp(regexSource, 'i') } catch (error) { throw codedError(`dsh_browser_find:invalid_regex: ${error instanceof Error ? error.message : String(error)}`, 'BROWSER_FIND_INVALID_REGEX', 'invalid_regex') }
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, exec.signal).catch(() => undefined)
      const requestedResults = Number(args.maxResults ?? (args.all === true ? 50 : 5))
      const maxResults = Number.isFinite(requestedResults) ? Math.max(1, Math.min(50, Math.floor(requestedResults))) : 5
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
      rememberObservationRefs(state, taskKey(exec), session, result.url, 'a11y', result.nodes, epoch, cited, result.mutationGeneration)
      const truncated = result.truncated === true || totalMatches > hits.length
      const artifact = artifactDecision(args.output, formatFindHits(hits, truncated).length) ? await writeObservationArtifact(ctx, exec, 'find', formatFindHits(hits, truncated)) : undefined
      return { count: hits.length, ...(truncated ? { truncated: true } : {}), hits, ...artifact }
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
    name: 'dsh_browser_state',
    description: 'Compact page summary: URL, title, load state, in-flight requests/quiet time, control counts, scroll/viewport/DPR, selection, and first 400 visible chars. Use before a full snapshot or after an action to check page movement.',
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
