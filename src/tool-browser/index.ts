/**
 * Model-facing browser tools over `ctx.browser`, assembled: config, the prompt guides, safe
 * registration, the `core` surface's loader and the code tool. The tools live in `tools-*.ts`,
 * their shared per-apply state in `state.ts` and the page-probe client in `probe-client.ts`.
 *
 * Session lifecycle is owned at the plugin level: each calling task (a DSH session) gets its own
 * browser session, so concurrent tasks never fight over tabs, history, or navigation state.
 * @module dsh-browser/tool-browser
 */

import type { Context } from '@deepseek-ai/cordis'
import { BrowserTakeovers, installTakeovers } from './takeover.ts'
import { TAKEOVER_TOOL } from '../takeover-protocol.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { BrowserToolError, toBrowserToolError } from './errors.ts'
import { CODE_PROMPT, CODE_TOOL, createCodeTool, type CatalogTool, type PagePulse } from './code-tool.ts'
import { pageOperationValue } from './probe-client.ts'
import { resolveTabHandle } from '../browser/handles.ts'
import { readSurface, createState, liveStates, READ_ONLY_TOOLS, isReadOnlyToolCall, taskKey, withExecutionSnapshot, type ToolScope, maxWaitFor, MAX_FILL_FIELDS, REGISTRATION_ORDER } from './state.ts'
import { navigationTools } from './tools-navigation.ts'
import { COMPAT_REPORT_ROUTE, TOOL_DEFAULT_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
import { observationTools } from './tools-observation.ts'
import { interactionTools } from './tools-interaction.ts'
import { debugTools } from './tools-debug.ts'
import { webFetchTools } from './tools-web-fetch.ts'
import { fetchJsonTools } from './tools-fetch-json.ts'
import { networkRequestTools } from './tools-network-request.ts'
import { referenceTools } from './tools-reference.ts'
import { browserTaskTools } from './tools-tasks.ts'
import { createToolRuntime, registerTool, type ToolProjectionEntry } from '../compat/tool-runtime.ts'
import { browserInvocations, invocationErrorCode } from '../browser/invocation.ts'
import { sanitizeRenderBlocks } from './unicode-text.ts'
import { dualSurfaceAllows, dualSurfaceMode, PTC_SURFACE_TOOLS, STANDARD_SURFACE_TOOLS } from './surface-projection.ts'

export { READ_ONLY_TOOLS, isReadOnlyToolCall, internals } from './state.ts'
export * from './surface-projection.ts'

// One line at registration: tool handlers are registered once per host start, and a recomposition does
// not re-register them. Printing the resolved surface here is the only reliable way to tell WHICH build a
// live host is actually running, instead of inferring it from behaviour.
try { console.log('[tool-browser] registered, surface=' + readSurface()) } catch { /* logging only */ }


function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'undefined'
}

function failureSignature(error: unknown): string {
  const row = error as { code?: unknown; errorClass?: unknown; message?: unknown } | undefined
  return `${String(row?.code ?? '')}\0${String(row?.errorClass ?? '')}\0${String(row?.message ?? error)}`
}

/** Approximate output size without retaining or concatenating the output content. */
function outputByteSizeMeasured(value: unknown, depth = 0, budget = { nodes: 1_000 }): number {
  if (budget.nodes <= 0) return 0
  budget.nodes -= 1
  if (value === undefined) return 0
  if (value === null) return 4
  if (typeof value === 'string') return Buffer.byteLength(value)
  if (typeof value === 'number' || typeof value === 'boolean') return 8
  if (depth >= 4) return 16
  if (Array.isArray(value)) return value.slice(0, 100).reduce((sum, item) => sum + outputByteSizeMeasured(item, depth + 1, budget), 2)
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).slice(0, 100)
      .reduce((sum, [key, item]) => sum + Buffer.byteLength(key) + outputByteSizeMeasured(item, depth + 1, budget), 2)
  }
  return 16
}

function outputByteSize(value: unknown): number {
  try { return outputByteSizeMeasured(value) } catch { return 0 }
}

function artifactWrittenMeasured(value: unknown, depth = 0, budget = { nodes: 1_000 }): boolean {
  if (budget.nodes <= 0 || typeof value !== 'object' || value === null || depth >= 4) return false
  budget.nodes -= 1
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if ((key === 'artifactPath' || key === 'deliverableManifestPath' || key === '_dshArtifact') && typeof item === 'string') return true
    if (key === 'artifacts' && Array.isArray(item) && item.length > 0) return true
    if (artifactWrittenMeasured(item, depth + 1, budget)) return true
  }
  return false
}

function artifactWritten(value: unknown): boolean {
  try { return artifactWrittenMeasured(value) } catch { return false }
}

function telemetryErrorFields(error: unknown): { errorClass?: string; staleRef?: boolean; repeatedFailure?: boolean } {
  const errorClass = typeof (error as { errorClass?: unknown } | undefined)?.errorClass === 'string'
    ? (error as { errorClass: string }).errorClass
    : undefined
  return {
    ...errorClass === undefined ? {} : { errorClass },
    ...errorClass === 'stale_ref' || errorClass === 'stale_input' ? { staleRef: true } : {},
    ...errorClass === 'repeated_failure' ? { repeatedFailure: true } : {},
  }
}

function withUnicodeSafeRender<T>(definition: T): T {
  const output = (definition as { output?: { render?: (args: never, value: never) => readonly unknown[] } }).output
  if (output?.render === undefined) return definition
  const render = output.render
  return { ...(definition as object), output: { ...output, render: (args: never, value: never) => sanitizeRenderBlocks(render(args, value)) } } as T
}

/** Plugin name used by loader diagnostics. */
export const name = 'tool-browser'
/** The tool registry, browser seam, and system-prompt registry this tool layer consumes. */
export const inject = ['tools', 'browser', 'systemPrompt']

/** Plugin config: tool timeouts and session defaults. */
export interface Config {
  /** Cooperative tool-call budget in ms. Default 60000. */
  readonly timeoutMs?: number
  /** Whether to offer tab-management tools. Default true. */
  readonly tabTools?: boolean
  /** Optional initial allow-list of browser tool names; other tools are refused. */
  readonly allowedActions?: readonly string[]
  /**
   * What the model sees. "dual" (default): the 2.0 minimal surface chosen by ptcRuntimeActive() —
   * standard mode is dsh_browser_code plus a few non-REPL shells; PTC mode is seven flat
   * primitives plus dsh_browser_code. "core" is the legacy grouped surface; "code" is the
   * code-only surface; "tools" registers every single-action tool.
   */
  readonly surface?: 'dual' | 'core' | 'code' | 'tools'
  /** Allow browser-outside web_fetch to reach private/local network addresses. Default true through settings; legacy plugin config can still force it. */
  readonly webFetchAllowPrivateNetwork?: boolean
  /** Optional operator-configured static HTTP/HTTPS egress proxy for browser-outside web_fetch; empty inherits environment/OS proxy settings. */
  readonly webFetchProxyUrl?: string
}

/** Tool loaded on demand: registers a group of browser tools for the rest of the run. */
export const LOAD_TOOL = 'dsh_browser_load_tools'

/** Tools the model sees from the start on the default `core` surface. */
export const CORE_TOOLS: ReadonlySet<string> = new Set([
  'dsh_browser_open', 'dsh_browser_snapshot', 'dsh_browser_a11y', 'dsh_browser_state', 'dsh_browser_screenshot',
  'dsh_browser_content', 'dsh_browser_scrape', 'dsh_browser_do', 'dsh_browser_wait', 'dsh_browser_find',
  'dsh_browser_request_takeover', 'dsh_browser_handoff', 'dsh_browser_help',
])

/**
 * The rest of the catalog, loaded by group with dsh_browser_load_tools. Loaded groups stay in the
 * surface until compatibility policy hides them; correctness and fail-closed behavior outrank
 * prompt-prefix cacheability. Any tool not named here or in CORE_TOOLS belongs to `more`.
 */
export const TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = {
  interaction: ['dsh_browser_click', 'dsh_browser_input', 'dsh_browser_key', 'dsh_browser_scroll', 'dsh_browser_get_value', 'dsh_browser_hover', 'dsh_browser_pointer', 'dsh_browser_drag'],
  forms: ['dsh_browser_file_grant', 'dsh_browser_upload', 'dsh_browser_dialog', 'dsh_browser_checkout_evidence'],
  navigation: ['dsh_browser_navigate', 'dsh_browser_tabs', 'dsh_browser_download', 'dsh_browser_visited'],
  fetch: ['dsh_browser_web_fetch', 'dsh_browser_web_fetch_batch'],
  debug: ['dsh_browser_console', 'dsh_browser_network', 'dsh_browser_network_request', 'dsh_browser_wait_for_response', 'dsh_browser_data_sources', 'dsh_browser_fetch_json', 'dsh_browser_assert', 'dsh_browser_doctor', 'dsh_browser_challenge'],
  auth: ['dsh_browser_login_status', 'dsh_browser_fill_saved_login', 'dsh_browser_auth'],
  reference: ['dsh_browser_reference_capture', 'dsh_browser_reference_list', 'dsh_browser_reference_reveal'],
  tasks: ['dsh_browser_task_start', 'dsh_browser_task_status', 'dsh_browser_task_steer', 'dsh_browser_task_stop', 'dsh_browser_task_answer'],
  session: ['dsh_browser_session', 'dsh_browser_reset', 'dsh_browser_restrict', 'dsh_browser_shortcuts'],
  more: ['dsh_browser_history', 'dsh_browser_replay'],
}

/**
 * Tools that exist only for background worker cells: they are callable through the code tool's
 * `tools.dsh_browser_*` dispatch but must never be registered on the agent's tool surface.
 */
export const WORKER_ONLY_TOOLS: ReadonlySet<string> = new Set(['dsh_browser_task_question'])

/** Short model-facing meaning of each loadable group; exact names are returned after loading. */
const TOOL_GROUP_SUMMARIES: Readonly<Record<string, string>> = {
  interaction: 'click/input/form/pointer input',
  forms: 'uploads/dialogs/checkout evidence',
  navigation: 'navigation/tabs/downloads',
  fetch: 'direct public HTTP fetch (single/batch)',
  debug: 'console/network/assertions',
  auth: 'sign-in status/saved login/session cookies',
  reference: 'page text/image citation capsules',
  tasks: 'background browser worker tasks',
  session: 'session info/reset/restrictions/shortcuts',
  more: 'rest',
}

/**
 * Minimal static routing hint for the `core` surface. Detailed tool guidance lives in each tool's
 * description, runtime CHALLENGE banners, and SKILL.md so unrelated conversations do not pay for
 * a long global manual or inherit cross-plugin behavior rules.
 */
const CORE_PROMPT = 'Use DSH search/fetch for ordinary reads; load browser fetch for artifact/hash/projection/batch/range/cache/proxy evidence; use dsh_browser_* for live/login pages. Use snapshot/a11y refs in dsh_browser_do; reuse state.refs. Use dsh_browser_code only when deterministic tools fail. Load extras via dsh_browser_load_tools; follow CHALLENGE banners.'

/** Minimal static routing hint for the `tools` surface. */
const TOOLS_PROMPT = 'Use DSH search/fetch first; use dsh_browser_* for live pages. Locate with a11y/snapshot, fill with dsh_browser_input, list with dsh_browser_scrape, batch with dsh_browser_do, verify with dsh_browser_assert/console/network; reuse state.refs; follow CHALLENGE banners.'

/** Minimal routing hint for the 2.0 dual surface. */
const DUAL_PROMPT = 'Browser: use dsh_browser_code as the persistent raw-CDP JS REPL. Standard shells: open, screenshot, web_fetch, request_takeover. PTC mode also exposes tabs, snapshot and do (act). Follow CHALLENGE banners.'

/** Register all browser tools with `ctx.tools`. */
export function apply(ctx: Context, config: Config = {}): void {
  const timeoutMs = config.timeoutMs ?? TOOL_DEFAULT_TIMEOUT_MS
  const surface = config.surface ?? 'dual'
  const maxWaitMs = maxWaitFor(timeoutMs)
  const maxFillFields = MAX_FILL_FIELDS
  // A scoped registry selects an executor per agent; older hosts expose that through
  // selectExecutor and accept conditional `when` predicates. Hosts with a root registry
  // (setRoot) already route registrations to their selected root and have no per-tool filter.
  const scopedDual = surface === 'dual' && typeof (ctx.tools as unknown as { readonly selectExecutor?: unknown }).selectExecutor === 'function'
    && typeof (ctx.tools as unknown as { readonly setRoot?: unknown }).setRoot !== 'function'
  const dualMode = surface === 'dual' ? dualSurfaceMode(ctx) : undefined
  // Per-context state: sessions, in-flight opens, and the restriction are
  // scoped to THIS plugin apply, so parallel contexts never share sessions
  // or leak restrictions into each other.
  const state = createState()
  const takeovers = new BrowserTakeovers()
  installTakeovers(ctx, takeovers)
  liveStates.add(state)
  ctx.effect(() => () => { liveStates.delete(state) })
  // Re-apply resets the restriction: an omitted allowedActions lifts it.
  state.configRestrictedTo = config.allowedActions !== undefined ? [...config.allowedActions] : undefined

  ctx.systemPrompt.section({
    name: 'tool:dsh-browser-reference-presentation',
    order: 151,
    text: 'Browser references are already displayed as interactive capsules. The capsules provide source navigation. Do not repeat browser-reference markers, dsh-browser-ref: URIs, source URLs, or source/citation links in replies; answer using the quoted content instead.',
  })

  ctx.systemPrompt.section({
    name: 'tool:dsh-builtin-browser',
    // Tool guidance band is 100-199; 150 keeps clear of the common 110/120
    // tool sections so ordering does not depend on plugin load sequence.
    order: 150,
    text: surface === 'code'
      ? CODE_PROMPT
      : surface === 'core'
      ? CORE_PROMPT
      : surface === 'dual'
      ? DUAL_PROMPT
      : TOOLS_PROMPT,
  })

  /**
   * Register one tool, turning a name collision into a warning instead of a dead apply.
   *
   * Registering the tools in sequence without this is how ONE taken name becomes thirty-two
   * missing ones: the throw aborts the rest of the apply, and what the user sees is a plugin that
   * half-exists. That is precisely the shape of the failure reported against a sibling plugin,
   * where the first spec collided and all six vanished behind a `console.warn` a desktop user
   * never sees.
   *
   * A name this plugin cannot have is worth a sentence in the log, not the toolset.
   * @param definition - the tool to register.
   */
  // One store for this apply: it caches by mtime, so reading it per download is a stat, not a parse.
  const catalog = new Map<string, CatalogTool>()
  const manuallyLoaded = new Set<string>()
  const registrations = new Map<string, () => void>()
  const registrationSignatures = new Map<string, string>()
  const projectedNames = [...new Set([...REGISTRATION_ORDER, CODE_TOOL, TAKEOVER_TOOL])]
  const runtime = createToolRuntime(projectedNames)
  const projectionFor = (name: string): ToolProjectionEntry | undefined => runtime.projectionFor(name)
  const compatibleVisible = (name: string): boolean => projectionFor(name)?.visible !== false
    && (name !== 'dsh_browser_auth' || runtime.authEverUseful)
  // Worker-only tools (the worker-side question gate) stay in the catalog so a background
  // worker cell can call them through `tools.dsh_browser_*`, but they are never registered on
  // either agent surface: the main agent cannot call them, so their schemas are pure noise.
  const surfaceVisible = (name: string): boolean => {
    if (WORKER_ONLY_TOOLS.has(name)) return false
    if (surface === 'tools') return true
    if (name === TAKEOVER_TOOL) return true
    if (surface === 'core') return CORE_TOOLS.has(name) || manuallyLoaded.has(name)
    if (surface !== 'dual') return false
    if (scopedDual) return STANDARD_SURFACE_TOOLS.has(name) || PTC_SURFACE_TOOLS.has(name)
    return (dualMode === 'ptc' ? PTC_SURFACE_TOOLS : STANDARD_SURFACE_TOOLS).has(name)
  }
  const projectionKey = (name: string): string => JSON.stringify({
    auth: name === 'dsh_browser_auth' ? runtime.authEverUseful : undefined,
    projection: projectionFor(name),
  })
  const registrationWarning = (name: string, error: unknown): void => {
    ctx.logger?.warn?.(
      `dsh-builtin-browser: could not register ${name} (${String(error)}). Another `
      + 'plugin has probably taken that name — browser tool names are a shared namespace. The '
      + 'rest of this plugin\'s tools are unaffected.',
    )
  }
  const registerCatalogTool = (name: string): void => {
    const definition = catalog.get(name)
    if (definition === undefined || registrations.has(name)) return
    try {
      const when = scopedDual
        ? (context?: { readonly agent?: unknown }): boolean => dualSurfaceAllows(name, ctx, context)
        : undefined
      const dispose = when === undefined
        ? ctx.tools.register(definition as unknown as ReturnType<typeof defineTool>)
        : registerTool(ctx.tools, definition as unknown, when)
      registrations.set(name, typeof dispose === 'function' ? dispose as () => void : () => {})
      registrationSignatures.set(name, projectionKey(name))
    } catch (error) {
      registrationWarning(name, error)
    }
  }
  const unregisterCatalogTool = (name: string): void => {
    const dispose = registrations.get(name)
    if (dispose === undefined) return
    registrations.delete(name)
    registrationSignatures.delete(name)
    try { dispose() } catch { /* Unregistration must not block the rest of a projection refresh. */ }
  }
  const syncCatalogTool = (name: string): void => {
    const shouldRegister = compatibleVisible(name) && surfaceVisible(name)
    const registered = registrations.has(name)
    if (shouldRegister && !registered) registerCatalogTool(name)
    else if (shouldRegister && registrationSignatures.get(name) !== projectionKey(name)) {
      unregisterCatalogTool(name)
      registerCatalogTool(name)
    } else if (!shouldRegister && registered) unregisterCatalogTool(name)
  }
  const registerSafely = (definition: ReturnType<typeof defineTool>): void => {
    try {
      definition = withUnicodeSafeRender(definition)
      const execute = definition.execute.bind(definition)
      const name = definition.name
      const originalDescription = definition.description
      definition = { ...definition,
        get description() {
          const projected = projectionFor(name)
          return projected !== undefined && projected.status !== 'available'
            ? `${originalDescription} Compatibility: ${projected.status} (${projected.reasonCodes.join(', ') || projected.status}).`
            : originalDescription
        },
        execute: async (args, exec) => {
        const projected = projectionFor(name)
        const invocationSnapshot = runtime.execution.live()
        return (async () => {
        const owner = taskKey(exec)
        const browser = ctx.get('browser')
        const initialSession = state.authority.sessionFor(owner)
        const argumentTab = typeof (args as { tabId?: unknown }).tabId === 'string' ? (args as { tabId: string }).tabId : undefined
        const epochNeeded = !isReadOnlyToolCall(name, args)
        const epochFor = async (session: typeof initialSession) => {
          if (!epochNeeded || browser === undefined || session === undefined) return undefined
          try { return await browser.pageEpoch(session, (exec as { signal?: AbortSignal } | undefined)?.signal) } catch { return undefined }
        }
        const carrierFor = (session: typeof initialSession) => {
          if (browser === undefined) return undefined
          try { return browser.carrierNameForSession?.(session) ?? browser.providerIdForSession(session) } catch { return undefined }
        }
        // Epoch observation must not delay or reorder the action it describes. Start it in parallel;
        // the completion path attaches whatever the carrier could observe.
        const pageBeforeReading = epochFor(initialSession)
        const receipt = browserInvocations.begin({
          tool: name,
          owner,
          feature: projected?.features,
          session: initialSession,
          tab: argumentTab,
          carrier: carrierFor(initialSession),
          surface,
          takeoverTriggered: name === TAKEOVER_TOOL,
          policyRevision: invocationSnapshot.policy.revision,
          executionRevision: invocationSnapshot.revision,
        })
        const resultFailure = (value: unknown): { code: string } | undefined => {
          if (name === 'dsh_browser_reference_capture' && (value as { ok?: unknown } | undefined)?.ok !== true) return { code: 'REFERENCE_CAPTURE_EMPTY' }
          if (name === 'dsh_browser_reference_reveal') {
            const status = (value as { status?: unknown } | undefined)?.status
            if (status !== 'revealed') return { code: `REFERENCE_REVEAL_${typeof status === 'string' ? status.replaceAll('-', '_').toUpperCase() : 'FAILED'}` }
          }
          if (name === TAKEOVER_TOOL) {
            const outcome = (value as { outcome?: unknown } | undefined)?.outcome
            if (outcome !== 'done') return { code: `BROWSER_TAKEOVER_${typeof outcome === 'string' ? outcome.toUpperCase() : 'FAILED'}` }
          }
          return undefined
        }
        let receiptFinished = false
        const finish = async (outcome: 'ok' | 'error', error?: unknown, value?: unknown) => {
          if (receiptFinished) return
          receiptFinished = true
          const finalSession = state.authority.sessionFor(owner) ?? initialSession
          browserInvocations.finish(receipt, outcome, {
            session: finalSession,
            carrier: carrierFor(finalSession),
            pageBefore: await pageBeforeReading,
            pageAfter: name === 'dsh_browser_reset' || (name === 'dsh_browser_tabs' && (args as { action?: unknown }).action === 'close') ? undefined : await epochFor(finalSession),
            outputBytes: outputByteSize(value),
            artifactWritten: artifactWritten(value),
            ...outcome === 'error' ? { errorCode: invocationErrorCode(error), ...telemetryErrorFields(error) } : {},
          })
        }
        try {
          if (projected?.visible === false) {
            throw new BrowserToolError(`browser: ${name} is not available in this host (${projected.reasonCodes.join(', ') || projected.status}); see ${COMPAT_REPORT_ROUTE}`, 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE')
          }
          if (name !== TAKEOVER_TOOL && takeovers.blocks(owner)
            && (!isReadOnlyToolCall(name, args) || ['dsh_browser_reset', 'dsh_browser_reference_reveal'].includes(name))) {
            const requested = (args as { tabId?: string }).tabId
            let tab = requested
            if (requested?.startsWith('dsh-tab:')) {
              const session = state.authority.sessionFor(owner)
              if (session) tab = resolveTabHandle(state.authority.handle(owner, session), requested).tab
            }
            if (tab === undefined || takeovers.blocks(owner, tab)) {
              throw new BrowserToolError('Browser tab is awaiting human takeover. Agent browser actions are refused until the human confirms completion or skips the request.', 'BROWSER_TAKEOVER_PENDING')
            }
          }
          const repeatKey = `${owner}\0${name}`
          const argsKey = canonicalJson(args)
          const priorFailure = state.repeatedFailuresByTaskTool.get(repeatKey)
          if (priorFailure !== undefined && priorFailure.count >= 2 && priorFailure.signature.startsWith(argsKey + '\0')) {
            (() => {
              const error = new BrowserToolError(`repeated_failure: ${name} already failed twice with identical arguments and the same error. Do not retry it unchanged; inspect dsh_browser_state (or dsh_browser_doctor when the debug group is loaded) to diagnose the page or session, re-observe the page, change the target/input, or ask the human. Previous error: ${priorFailure.message}`, 'BROWSER_REPEATED_FAILURE')
              Object.defineProperty(error, 'errorClass', { value: 'repeated_failure', configurable: true })
              throw error
            })()
          }
          try {
            const value = await execute(args, withExecutionSnapshot(exec, invocationSnapshot))
            if (['dsh_browser_snapshot', 'dsh_browser_a11y', 'dsh_browser_state', 'dsh_browser_find'].includes(name)) {
              for (const key of [...state.repeatedFailuresByTaskTool.keys()]) if (key.startsWith(`${owner}\0`)) state.repeatedFailuresByTaskTool.delete(key)
            }
            state.repeatedFailuresByTaskTool.delete(repeatKey)
            const failure = resultFailure(value)
            await finish(failure === undefined ? 'ok' : 'error', failure, value)
            return value
          } catch (error) {
            const converted = toBrowserToolError(error, (exec as { signal?: AbortSignal } | undefined)?.signal)
            const signature = `${argsKey}\0${failureSignature(converted)}`
            const prior = state.repeatedFailuresByTaskTool.get(repeatKey)
            if (!(converted instanceof Error && converted.message.includes('stale_observation:'))) state.repeatedFailuresByTaskTool.set(repeatKey, {
              signature,
              count: prior?.signature === signature ? prior.count + 1 : 1,
              message: converted instanceof Error ? converted.message : String(converted),
            })
            await finish('error', converted)
            throw converted
          }
        } catch (error) {
          if (!receiptFinished) {
            const converted = toBrowserToolError(error, (exec as { signal?: AbortSignal } | undefined)?.signal)
            await finish('error', converted)
            throw converted
          }
          throw error
        }
        })()
      } }
      catalog.set(definition.name, definition as unknown as CatalogTool)
      syncCatalogTool(definition.name)
    } catch (error) {
      registrationWarning(definition.name, error)
    }
  }

  // Orchestration tools registered outside the catalog still need one invocation trace. They do
  // not own a page directly, so their browser subcalls carry the before/after document epochs.
  const traceOrchestration = <Args, Result>(toolName: string, execute: (args: Args, exec: never) => Promise<Result>) => {
    return async (args: Args, exec: never): Promise<Result> => {
      const owner = taskKey(exec)
      const session = state.authority.sessionFor(owner)
      const browser = ctx.get('browser')
      const invocationSnapshot = runtime.execution.live()
      const receipt = browserInvocations.begin({
        tool: toolName,
        owner,
        feature: projectionFor(toolName)?.features,
        session,
        carrier: (() => { try { return browser?.carrierNameForSession?.(session) ?? browser?.providerIdForSession(session) } catch { return undefined } })(),
        surface,
        takeoverTriggered: toolName === TAKEOVER_TOOL,
        policyRevision: invocationSnapshot.policy.revision,
        executionRevision: invocationSnapshot.revision,
      })
      try {
        const value = await execute(args, exec)
        browserInvocations.finish(receipt, 'ok', {
          session: state.authority.sessionFor(owner) ?? session,
          outputBytes: outputByteSize(value),
          artifactWritten: artifactWritten(value),
        })
        return value
      } catch (error) {
        const converted = toBrowserToolError(error, (exec as { signal?: AbortSignal } | undefined)?.signal)
        browserInvocations.finish(receipt, 'error', {
          errorCode: invocationErrorCode(converted),
          ...telemetryErrorFields(converted),
          session: state.authority.sessionFor(owner) ?? session,
        })
        throw converted
      }
    }
  }

  let workerCodeTool: CatalogTool | undefined
  const scope: ToolScope = { ctx, config, state, takeovers, execution: runtime.execution, timeoutMs, maxWaitMs, maxFillFields, surface }
  const definitions = new Map([
    ...debugTools(scope), ...fetchJsonTools(scope), ...webFetchTools(scope), ...networkRequestTools(scope), ...navigationTools(scope), ...observationTools(scope),
    ...interactionTools(scope), ...referenceTools(scope), ...browserTaskTools(scope, () => workerCodeTool),
  ].map(definition => [definition.name, definition] as const))
  for (const toolName of REGISTRATION_ORDER) {
    const definition = definitions.get(toolName)
    if (definition !== undefined) registerSafely(definition)
  }

  let unregisterCodeTool = (): void => {}
  let codeToolRegistered = false
  let syncCodeTool = (): void => {}
  {
    try {
      // Reads the page the action left behind without starting a session or installing the probe.
      const pulse = async (exec: never): Promise<PagePulse | undefined> => {
        const browser = ctx.get('browser')
        const session = state.authority.sessionFor(taskKey(exec))
        if (browser === undefined || session === undefined) return undefined
        try {
          const raw = JSON.parse(await pageOperationValue(browser, session, { operation: 'pulse' }, (exec as { signal?: AbortSignal }).signal)) as Partial<PagePulse> | null
          if (typeof raw?.title !== 'string') return undefined
          return {
            title: raw.title,
            alerts: Array.isArray(raw.alerts) ? raw.alerts.filter(text => typeof text === 'string') : [],
            dialogs: Array.isArray(raw.dialogs) ? raw.dialogs.filter(row => typeof row?.at === 'number' && typeof row.kind === 'string') : [],
            probe: Number(raw.probe) || 0,
          }
        } catch {
          return undefined
        }
      }
      const code = createCodeTool(catalog, pulse)
      // Browser batching is browser-owned in every executor. Under PTC the host may expose only
      // run_code as transport, but this registration remains bound inside programs instead of
      // depending on PTC's own batching semantics.
      const tracedCodeTool = withUnicodeSafeRender({ ...code.tool, execute: traceOrchestration(CODE_TOOL, code.tool.execute.bind(code.tool)) })
      workerCodeTool = tracedCodeTool as unknown as CatalogTool
      syncCodeTool = () => {
        const shouldRegister = surface !== 'tools' && projectionFor(CODE_TOOL)?.visible !== false
        if (shouldRegister && !codeToolRegistered) {
          try {
            const dispose = registerTool(ctx.tools, tracedCodeTool)
            unregisterCodeTool = typeof dispose === 'function' ? dispose as () => void : () => {}
            codeToolRegistered = true
          } catch (error) {
            ctx.logger?.warn?.(`dsh-builtin-browser: could not register ${CODE_TOOL} (${String(error)}).`)
          }
        } else if (!shouldRegister && codeToolRegistered) {
          try { unregisterCodeTool() } catch { /* Projection cleanup continues after a registry failure. */ }
          unregisterCodeTool = () => {}
          codeToolRegistered = false
        }
      }
      syncCodeTool()
      ctx.effect(() => code.dispose)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-builtin-browser: could not register ${CODE_TOOL} (${String(error)}).`)
    }
  }
  if (surface === 'core') {
    const grouped = new Set(Object.values(TOOL_GROUPS).flat())
    const members = (group: string): string[] => (group === 'more'
      ? [...new Set([...(TOOL_GROUPS.more ?? []), ...[...catalog.keys()].filter(name => !CORE_TOOLS.has(name) && !grouped.has(name)).sort()])]
      : (TOOL_GROUPS[group] ?? []))
      .filter(name => catalog.has(name) && !WORKER_ONLY_TOOLS.has(name))
    try {
      const loader = defineTool({
        name: LOAD_TOOL,
        description: `Load optional browser tool groups for the rest of the run: ${Object.keys(TOOL_GROUPS).map(group => `${group}=${TOOL_GROUP_SUMMARIES[group] ?? group}`).join('; ')}. dsh_browser_code can still call gated catalog actions.`,
        parameters: {
          groups: { type: 'array', items: { type: 'string', enum: Object.keys(TOOL_GROUPS) }, required: true, description: 'Groups to load.' },
        },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: {
            loaded: { type: 'array', items: { type: 'string' }, required: true },
            available: { type: 'array', items: { type: 'string' }, required: true },
            unavailable: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
          } },
          render: (_args, value) => [{ type: 'text', text: [
            value.loaded.length > 0 ? `Loaded: ${value.loaded.join(', ')}.` : `Already loaded: ${value.available.join(', ')}.`,
            ...value.unavailable.map(row => `${row.name} unavailable: ${row.reasons}${row.hint === '' ? '' : ` — ${row.hint}`}`),
          ].filter(part => part !== '').join('\n') }],
        },
        isConcurrencySafe: () => false,
        async execute(args) {
          const groups = Array.isArray(args.groups) ? args.groups.map(String) : []
          const unknown = groups.filter(group => !(group in TOOL_GROUPS))
          if (groups.length === 0 || unknown.length > 0) throw new BrowserToolError(`unknown tool group(s): ${unknown.join(', ') || '(none given)'}; groups are ${Object.keys(TOOL_GROUPS).join(', ')}`, 'BROWSER_UNKNOWN_TOOL_GROUP')
          const names = [...new Set(groups.flatMap(members))]
          const fresh: string[] = []
          const unavailable: { readonly name: string; readonly reasons: string; readonly hint: string }[] = []
          const hintFor = (reasonCodes: readonly string[]): string => {
            if (reasonCodes.includes('execute-gate-off')) return 'Enable Browser → actions → allowExecute in settings, then retry.'
            if (reasonCodes.includes('download-gate-off')) return 'Enable Browser → actions → allowDownload in settings, then retry.'
            if (reasonCodes.includes('credential-read-gate-off') || reasonCodes.includes('credential-write-gate-off')) return 'Review Browser credential settings, then retry.'
            return 'Open the browser compatibility report for host-specific recovery.'
          }
          for (const name of names) {
            const definition = catalog.get(name)
            if (definition === undefined) continue
            const alreadyLoaded = manuallyLoaded.has(name)
            if (!alreadyLoaded) manuallyLoaded.add(name)
            if (!compatibleVisible(name)) {
              const projected = projectionFor(name)
              const reasonCodes = projected?.reasonCodes.length === 0 ? [] : projected?.reasonCodes ?? [projected?.status ?? 'unavailable']
              unavailable.push({ name, reasons: reasonCodes.join(', ') || 'unavailable', hint: hintFor(reasonCodes) })
              continue
            }
            syncCatalogTool(name)
            if (registrations.has(name)) {
              if (!alreadyLoaded) fresh.push(name)
            } else unavailable.push({ name, reasons: 'registration-unavailable', hint: 'Another plugin may own this tool name; inspect the compatibility report.' })
          }
          return { loaded: [...new Set(fresh)], available: names.filter(name => registrations.has(name)), unavailable }
        },
      })
      ctx.tools.register(withUnicodeSafeRender({ ...loader, execute: traceOrchestration(LOAD_TOOL, loader.execute.bind(loader)) }))
    } catch (error) {
      ctx.logger?.warn?.(`dsh-builtin-browser: could not register ${LOAD_TOOL} (${String(error)}).`)
    }
  }

  const syncDynamicTools = (): void => {
    for (const name of catalog.keys()) syncCatalogTool(name)
    syncCodeTool()
  }
  const stopWatchingProjection = runtime.watchProjectionChanges(syncDynamicTools)
  ctx.effect(() => () => {
    stopWatchingProjection()
    unregisterCodeTool()
    for (const name of [...registrations.keys()]) unregisterCatalogTool(name)
  })
}
