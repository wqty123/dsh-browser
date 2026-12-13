/**
 * Debug and control tools: console, network, dialogs, assertions, doctor, help, batches, restriction, auth and human takeover.
 * @module dsh-browser/tool-browser/tools-debug
 */
import { type ToolRunContext, defineTool } from '@deepseek-ai/dsh-tools'
import { assertAllowed, agentOf, taskKey, ensureSession, executionSnapshotFor, type ToolScope, type ToolDefinition } from './state.ts'
import { BrowserToolError } from './errors.ts'
import type { TakeoverDecision } from '../takeover-protocol.ts'
import { regexMatchesBounded } from './safe-regex.ts'
import { credentialSurrogates } from '../browser/credentials.ts'
import { pageValue, pageOperationValue, installProbe, probe, probeLive, pause, poll, pageFingerprint, effectProperties, effectText, type ProbeRow, runChecks, mutationReceipt } from './probe-client.ts'
import { interactionEffect } from './interaction-effect.ts'
import type { JsonValue } from './download-handoff.ts'
import { rememberObservationRefs, resolveTargetRef } from './refs.ts'
import { selectAutocompleteSuggestion } from './autocomplete.ts'
import { isFillValue } from './form-values.ts'
import { projectElement } from './element-fields.ts'
import { redactBodyText } from '../browser/body-redaction.ts'
import { openCredentialVault } from '../host/credential-vault.ts'
import { formatSnapshot } from './tools-observation.ts'
import { readTelemetrySummary } from '../browser/telemetry-link.ts'
import { takeoverTool } from './tools-takeover.ts'
import { evidenceUrl, networkTool } from './tools-network-history.ts'
import { webFetchProxyDiagnostics } from '../host/web-fetch-proxy.ts'
/**
 * Define this module's tools for one apply.
 * @param scope - the apply's context, settings and per-apply state.
 * @returns the tool definitions, for the entry to register.
 */
const takeoverApprovalZh = (reason: string, instructions?: string): string => `请接管浏览器：${reason}（完成后点「允许一次」或侧栏「确认完成」）${instructions ? '\n' + instructions : ''}`
const DO_STEP_KINDS = ['open', 'tap', 'input', 'select', 'clear', 'field', 'type', 'key', 'scroll', 'back', 'forward', 'refresh', 'sleep_ms', 'wait_text', 'wait_gone', 'wait_url', 'wait_idle', 'wait_js', 'eval', 'check', 'snapshot']
const DO_STEP_SCHEMAS = [
  { type: 'object', additionalProperties: false, properties: { open: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { tap: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { input: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { select: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { clear: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { field: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { type: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { key: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { scroll: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { back: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { forward: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { refresh: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { sleep_ms: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { wait_text: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { wait_gone: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { wait_url: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { wait_idle: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { wait_js: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { eval: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { check: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: { snapshot: { type: 'json', required: true } } },
  { type: 'object', additionalProperties: false, properties: {
    action: { type: 'string', required: true, enum: ['open', 'click', 'tap', 'input', 'select', 'clear', 'fill', 'set_value', 'type', 'key', 'press', 'scroll', 'back', 'forward', 'refresh', 'sleep', 'wait_text', 'wait_gone', 'wait_url', 'wait_idle', 'wait_js', 'eval', 'check', 'snapshot'] },
    target: { type: 'json' }, text: { type: 'json' }, value: { type: 'json' }, key: { type: 'string' }, url: { type: 'string' },
    deltaY: { type: 'number' }, ms: { type: 'number' }, script: { type: 'string' }, intervalMs: { type: 'number' }, mode: { type: 'string', enum: ['replace', 'insert', 'append', 'key-events', 'clear'] }, selectSuggestion: { type: 'string' }, submit: { type: 'boolean' }, checked: { type: 'boolean' }, optionValue: { type: 'string' }, optionText: { type: 'string' }, optionIndex: { type: 'number' },
    selector: { type: 'string' }, js: { type: 'string' },
  } },
] as const
export function debugTools(scope: ToolScope): ToolDefinition[] {
  const { ctx, state, takeovers, timeoutMs, maxWaitMs, execution } = scope
  const tools: ToolDefinition[] = []
  tools.push(takeoverTool(scope, takeoverApprovalZh))

  tools.push(defineTool({
    name: 'dsh_browser_restrict',
    description: 'Allow only the listed browser tools; any other dsh_browser_* call is refused. Empty list or omitted lifts it. Never blocked whatever the list says — the observing tools (snapshot/a11y/content/scrape/screenshot/get_value/wait/challenge/tab listing/session/history/visited) and restrict/reset — so a restriction can always be read around and undone. A SOFT guardrail against stray clicks, NOT a security boundary: you can lift it with an empty list.',
    parameters: {
      allowed: {
        type: 'array',
        items: { type: 'string' },
        description: 'Allow-list of browser tool names; empty clears the restriction.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { restrictedTo: { type: 'array', required: true, items: { type: 'string' } }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: (value.restrictedTo as string[]).length > 0 ? `Restricted to: ${(value.restrictedTo as string[]).join(', ')}` : 'Restriction lifted.' }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      // Always allowed so the guard can be lifted.
      const allowed = args.allowed ?? []
      const unknown = allowed.filter((t: string) => !t.startsWith('dsh_browser_'))
      if (unknown.length > 0) {
        throw new Error(`dsh_browser_restrict: unknown tool name(s) ${unknown.map(t => `"${t}"`).join(', ')} (must start with "dsh_browser_")`)
      }
      // Empty list (or omitted) lifts this task's restriction; a non-empty list is its
      // new allow-list. Per task, not per plugin: this state object is shared by every
      // agent, so one value here used to lock every other task's browser tools.
      //
      if (allowed.length === 0) state.restrictedByTask.delete(taskKey(exec))
      else state.restrictedByTask.set(taskKey(exec), [...allowed])
      const current = state.restrictedByTask.get(taskKey(exec))
      return { restrictedTo: current === undefined ? [] : [...current], ...mutationReceipt('restrict', { tools: current === undefined ? [] : [...current] }) }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_fill_saved_login',
    description: 'Fill the single saved login matching the active page exact origin after fresh human approval. Never returns or exposes the password, never lists accounts, never submits the form, and refuses ambiguous accounts, cross-origin frames, navigation changes, and hosts without user approval. Available only when settings credentials.agentPasswordFill is "confirm" and arbitrary JavaScript execution is off.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        filled: { type: 'boolean', required: true },
        fields: { type: 'array', items: { type: 'string' }, required: true },
        submitted: { type: 'boolean', required: true },
        ...effectProperties,
      } },
      render: (_args, value) => [{ type: 'text', text: value.filled ? 'Filled the saved sign-in; the form was not submitted.' : 'Saved sign-in was not filled.' }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(_args, exec) {
      assertAllowed(state, 'dsh_browser_fill_saved_login', taskKey(exec))
      const gates = executionSnapshotFor(exec, execution).policy.gates
      if (!gates.agentPasswordFill) throw new BrowserToolError('browser: agent saved-password fill is switched off in settings (Browser → credentials)', 'BROWSER_CREDENTIAL_FILL_DISABLED')
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const owner = taskKey(exec)
      const session = await ensureSession(browser, state, owner, agentOf(exec))
      const epochBefore = await browser.pageEpoch?.(session, exec.signal)
      const snapshot = await browser.snapshot(session, exec.signal)
      const origin = new URL(snapshot.url).origin
      const vault = await openCredentialVault(undefined, undefined, { keyProtection: execution.live().preferences.credentials.keyProtection })
      const matches = vault.list(origin)
      if (matches.length !== 1) throw new BrowserToolError(matches.length === 0 ? 'browser: no saved login matches this exact origin' : 'browser: multiple saved logins match this origin; choose one in the browser chrome first', 'BROWSER_CREDENTIAL_FILL_AMBIGUOUS')
      const meta = matches[0]
      const approval = ctx.get('approval' as never) as unknown as { request(request: {
        agent: ToolRunContext['agent']; toolName: string; reason: string; displayReason: { en: string; zh: string };
        callId: ToolRunContext['callId']; signal: AbortSignal;
      }): Promise<TakeoverDecision> } | undefined
      if (approval === undefined) throw new BrowserToolError('browser: this host cannot ask the user to confirm saved-password fill', 'BROWSER_CREDENTIAL_FILL_CONFIRMATION_REQUIRED')
      const decision = await approval.request({
        agent: exec.agent,
        toolName: 'dsh_browser_fill_saved_login',
        callId: exec.callId,
        reason: `Allow filling the saved login for ${meta.username} on ${origin}? The password is not shown to the agent and the form is not submitted.`,
        displayReason: {
          en: `Allow filling the saved login for ${meta.username} on ${origin}? The password is not shown to the agent and the form is not submitted.`,
          zh: `允许在 ${origin} 填充 ${meta.username} 的已保存登录信息吗？密码不会展示给 Agent，也不会自动提交表单。`,
        },
        signal: exec.signal,
      })
      if (decision !== 'allowed-once') throw new BrowserToolError('browser: saved-password fill was not approved', 'BROWSER_CREDENTIAL_FILL_CONFIRMATION_REQUIRED')
      const approvedAt = Date.now()
      const epochAfter = await browser.pageEpoch?.(session, exec.signal)
      if (epochBefore === undefined || epochAfter === undefined || JSON.stringify(epochBefore) !== JSON.stringify(epochAfter)) {
        throw new BrowserToolError('browser: the approved document changed or cannot be verified', 'BROWSER_CREDENTIAL_FILL_EXPIRED')
      }
      if (!execution.live().policy.gates.agentPasswordFill) throw new BrowserToolError('browser: agent saved-password fill was switched off while approval was pending', 'BROWSER_CREDENTIAL_FILL_DISABLED')
      if (Date.now() - approvedAt > 30_000) throw new BrowserToolError('browser: saved-password fill approval expired before use', 'BROWSER_CREDENTIAL_FILL_EXPIRED')
      const result = await browser.fillSavedLogin(session, { credentialId: meta.id, origin, expectedEpoch: epochBefore }, exec.signal)
      if (!result.ok) throw new BrowserToolError(`browser: saved-password fill failed: ${String(result.exception).slice(0, 200)}`, 'BROWSER_CREDENTIAL_FILL_PAGE_UNSAFE')
      const value = typeof result.value === 'string' ? JSON.parse(result.value) as { filled?: number; username?: boolean; password?: boolean } : result.value as { filled?: number; username?: boolean; password?: boolean }
      if (value?.password !== true || Number(value.filled ?? 0) < 1) throw new BrowserToolError('browser: no usable login form was found on the exact-origin page', 'BROWSER_CREDENTIAL_FILL_PAGE_UNSAFE')
      return { filled: true, fields: [value.username === true ? 'username' : undefined, 'password'].filter((field): field is string => field !== undefined), submitted: false, ...mutationReceipt('fill_saved_login', { origin }) }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_auth',
    description: 'Export or restore the session\'s cookies (login state) through an opaque credential handle: "flush" returns a short-lived in-memory handle without exposing cookie names or values, "restore" imports that handle while the same host process is still running, and "revoke" invalidates it. Handles do not survive a host restart; cross-restart sign-in persistence belongs to the browser profile. Works on all carriers. Refused when the credential switch is off.',
    parameters: {
      action: { type: 'string', required: true, enum: ['flush', 'restore', 'revoke'], description: 'flush = export an opaque handle; restore = import that handle; revoke = invalidate it.' },
      credentialHandle: { type: 'string', description: 'Opaque handle returned by flush (required when action=restore or revoke).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          schema: { type: 'string' },
          credentialHandle: { type: 'string' },
          cookieCount: { type: 'number' },
          expiresAt: { type: 'string' },
          revocable: { type: 'boolean' },
          restored: { type: 'number' },
          revoked: { type: 'boolean' },
          ...effectProperties,
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.credentialHandle !== undefined ? `Exported ${value.cookieCount} cookies as an opaque credential handle (expires ${value.expiresAt}); cookie values were not exposed.` : value.revoked !== undefined ? value.revoked ? 'Revoked the credential handle.' : 'Credential handle was already unknown, expired, or revoked.' : `Restored ${value.restored} cookies from an opaque credential handle.` }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_auth', taskKey(exec))
      const gates = executionSnapshotFor(exec, execution).policy.gates
      if (args.action === 'flush' && !gates.credentialRead) {
        throw new BrowserToolError('browser: reading cookies is switched off in settings (Browser → credentials)', 'BROWSER_AUTH_DISABLED')
      }
      if ((args.action === 'restore' || args.action === 'revoke') && !gates.credentialWrite) {
        throw new BrowserToolError('browser: writing cookies is switched off in settings (Browser → actions)', 'BROWSER_AUTH_WRITE_DISABLED')
      }
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      if (args.action === 'flush') {
        const cookies = await browser.flushAuth(session)
        return { ...credentialSurrogates.export(cookies), ...mutationReceipt('auth', { action: 'flush' }) }
      }
      if (typeof args.credentialHandle !== 'string' || args.credentialHandle === '') {
        throw new Error(`dsh_browser_auth: action "${args.action}" needs the opaque credentialHandle returned by action "flush"`)
      }
      if (args.action === 'revoke') {
        const revoked = credentialSurrogates.revoke(args.credentialHandle)
        return { revoked, ...mutationReceipt('auth', { action: 'revoke' }, revoked) }
      }
      let list
      try {
        list = credentialSurrogates.resolve(args.credentialHandle)
      } catch (error) {
        throw new BrowserToolError(`browser: ${error instanceof Error ? error.message : String(error)}`, 'BROWSER_CREDENTIAL_HANDLE_INVALID')
      }
      const restored = await browser.restoreAuth(session, list as never)
      return { restored, ...mutationReceipt('auth', { action: 'restore', count: restored }, restored > 0) }
    },
  }))
  // Observation, assertion and batch work share one page-side probe installed through execute.
  tools.push(defineTool({
    name: 'dsh_browser_console',
    description: 'Read what the page has logged (console.log/info/warn/error/debug), newest last, capped at 200 lines. Use it when the screen does not explain a failure: a red toast, a form that silently refuses, a page that "just does nothing". Set clear:true first when you only want what happens next. A page that logs objects shows their JSON.',
    parameters: {
      limit: { type: 'number', description: 'How many lines, newest last (default 20, max 100).' },
      filter: { type: 'string', description: 'Only lines containing this text (case-insensitive).' },
      clear: { type: 'boolean', description: 'Clear the buffer before reading.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { entries: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true }, ...effectProperties },
      },
      render: (_args, value) => {
        const rows = value.entries as Array<{ level?: string; text?: string }>
        if (rows.length === 0) return [{ type: 'text', text: 'No console lines yet (nothing logged since the page probe was installed).' }]
        return [{ type: 'text', text: rows.map(row => `[${String(row.level)}] ${String(row.text)}`).join('\n') }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      await installProbe(browser, session, exec.signal)
      if (args.clear === true) await probe(browser, session, 'clear', ['console'], exec.signal)
      const entries = await probe<ProbeRow[]>(browser, session, 'read', ['console', args.filter ?? '', args.limit ?? 20], exec.signal)
      return { entries, ...mutationReceipt(args.clear === true ? 'clear_console' : 'read_console', 'console') }
    },
  }))
  tools.push(networkTool(scope))
  tools.push(defineTool({
    name: 'dsh_browser_data_sources',
    description: 'Find where the page keeps its data before reading the DOM: embedded state (__NEXT_DATA__, __NUXT_DATA__, window.__INITIAL_STATE__/__APOLLO_STATE__, application/json and ld+json scripts) with size, top-level keys and the largest arrays; the fetch/XHR APIs the page called (method, status, content type); data-like resources it fetched before the probe was installed; and endpoints it declares (preload as=fetch, data-api, data-endpoint). Shapes only, never bodies; API rows carry #endpoint refs accepted by dsh_browser_fetch_json. Use it before scraping a list, directory, paginated or lazy-loaded data: a JSON source is usually complete where the DOM is not.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          embedded: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          apis: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          resources: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          declared: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatDataSources(value as unknown as DataSources) }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const found = await probeLive<{ url: string; embedded: ProbeRow[]; apis: ProbeRow[]; resources: ProbeRow[]; declared: ProbeRow[] }>(browser, session, 'dataSources', [], exec.signal)
      const redactRows = (rows: ProbeRow[]) => rows.map(row => ({ ...row, ...typeof row.url === 'string' ? { url: evidenceUrl(row.url) } : {} }))
      return { url: evidenceUrl(found.url), embedded: found.embedded, apis: redactRows(found.apis), resources: redactRows(found.resources), declared: redactRows(found.declared) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_dialog',
    description: 'Report JavaScript dialogs (alert/confirm/prompt) the page raised, and choose how they are answered. Dialogs use the native browser UI by default. Setting policy "dismiss" answers alert/prompt with nothing and confirm with false, "accept" answers confirm with true and prompt with its current text. Policy "native" restores the original dialog functions. Reading preserves the current policy; changing it is an action. A dialog raised by the browser itself (beforeunload, HTTP auth) is not covered.',
    parameters: {
      policy: { type: 'string', enum: ['native', 'accept', 'dismiss'], description: 'Answer future dialogs this way.' },
      limit: { type: 'number', description: 'How many recent dialogs to return (default 10).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          policy: { type: 'string', required: true },
          dialogs: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
          ...effectProperties,
        },
      },
      render: (_args, value) => {
        const rows = value.dialogs as ProbeRow[]
        const head = `Dialog policy: ${String(value.policy)} (${String(value.policy) === 'accept' ? 'confirm→true, prompt→its text' : 'confirm→false, prompt→null'}).`
        if (rows.length === 0) return [{ type: 'text', text: `${head} No dialogs seen yet.` }]
        return [{ type: 'text', text: [head, ...rows.map(row => `${String(row.kind)} "${String(row.message)}" → ${String(row.answered)}`)] .join('\n') }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => false, // the policy is task-wide state
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_dialog', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      await installProbe(browser, session, exec.signal)
      const policy = args.policy === undefined
        ? await probe<string>(browser, session, 'dialogStatus', [], exec.signal)
        : await probe<string>(browser, session, 'setDialogPolicy', [args.policy], exec.signal)
      const dialogs = await probe<ProbeRow[]>(browser, session, 'read', ['dialogs', '', args.limit ?? 10], exec.signal)
      return { policy, dialogs, ...mutationReceipt(args.policy === undefined ? 'read_dialog_policy' : 'set_dialog_policy', { policy }) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_wait_for_response',
    description: 'Wait until a response whose address contains `urlContains` has arrived AFTER this call started: optional status (e.g. 200, or 4xx), bounded by timeoutMs. Use it instead of sleeping before a snapshot when a click submits a form or starts a fetch — it returns as soon as the server answered, and says what arrived when it did not. This is the "did the submit reach the server" question that a screenshot cannot answer.',
    parameters: {
      urlContains: { type: 'string', required: true, description: 'Substring of the request address.' },
      status: { type: 'number', description: 'Require this exact status (a non-zero status is required to match).' },
      timeoutMs: { type: 'number', description: 'How long to wait (default 15000, capped by the tool timeout).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          matched: { type: 'boolean', required: true },
          reason: { type: 'string', required: true },
          entry: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => {
        const entry = value.entry as Record<string, unknown> | undefined
        if (!value.matched) return [{ type: 'text', text: `No matching response: ${String(value.reason)}` }]
        return [{ type: 'text', text: `Matched: ${String(entry?.method)} ${String(entry?.status)} ${String(entry?.url)} (${String(entry?.ms)}ms)` }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      await installProbe(browser, session, exec.signal)
      const cursor = await probe<{ startedAt: number; sequence: number }>(browser, session, 'networkCursor', [], exec.signal)
      // Batched code holds back the triggering action until the cursor is captured.
      ;(exec as { armed?: () => void }).armed?.()
      const budget = Math.min(args.timeoutMs ?? 15_000, maxWaitMs)
      const found = await poll(async () => {
        const current = await probe<{ startedAt: number; sequence: number }>(browser, session, 'networkCursor', [], exec.signal)
        if (current.startedAt !== cursor.startedAt) throw new Error('the page changed while waiting for a response; start a new wait on the current page')
        const rows = await probe<ProbeRow[]>(browser, session, 'read', ['network', args.urlContains, 100], exec.signal)
        const fresh = rows.filter(row => Number(row.sequence) > cursor.sequence && Number(row.status) > 0)
        const exact = args.status === undefined ? fresh : fresh.filter(row => Number(row.status) === args.status)
        return exact.length > 0 ? exact[exact.length - 1] : undefined
      }, budget)
      if (found === undefined) {
        const rows = await probe<ProbeRow[]>(browser, session, 'read', ['network', args.urlContains, 60], exec.signal)
        const seen = rows.length === 0 ? 'nothing matched the address' : `${rows.length} older row(s) matched but none arrived after this call started`
        return { matched: false, reason: `${seen} within ${Math.round(budget / 1000)}s` }
      }
      return { matched: true, reason: 'response arrived', entry: found }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_assert',
    description: 'Assert facts about the page in one call and get a pass/fail per assertion with the evidence: a CSS selector exists, the body text contains something, the URL contains something, or a JavaScript expression is truthy. Use it to verify a step actually worked — "clicked" and "the form accepted it" are different claims — and before retrying anything that might have already taken effect.',
    parameters: {
      selector: { type: 'string', description: 'CSS selector that must match an element.' },
      text: { type: 'string', description: 'Text that must appear in the page body.' },
      url: { type: 'string', description: 'Substring the URL must contain.' },
      js: { type: 'string', description: 'Expression that must be truthy, e.g. document.querySelector("#ok") !== null.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pass: { type: 'boolean', required: true },
          checks: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
        },
      },
      render: (_args, value) => {
        const rows = value.checks as ProbeRow[]
        const lines = rows.map(row => `${row.pass === true ? 'PASS' : 'FAIL'} ${String(row.kind)}: ${String(row.expected)} → ${String(row.actual)}`)
        return [{ type: 'text', text: `${value.pass === true ? 'All checks passed.' : 'A check failed.'}\n${lines.join('\n')}` }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      await installProbe(browser, session, exec.signal)
      const spec = {
        ...args.selector !== undefined ? { selector: args.selector } : {},
        ...args.text !== undefined ? { text: args.text } : {},
        ...args.url !== undefined ? { url: args.url } : {},
        ...args.js !== undefined ? { js: args.js } : {},
      }
      if (Object.keys(spec).length === 0) throw new Error('dsh_browser_assert: give at least one of selector, text, url or js')
      return await runChecks(browser, session, spec, exec.signal)
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_doctor',
    description: 'Report the state of this task\'s browser: page URL, which tools the task restricted away, whether the page probe is installed, and what it has recorded (console lines, responses, dialogs, and how "settled" the page looks). Use it when something behaves oddly and the cause is not visible in the page — before guessing, or before telling the user the browser is broken.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { report: { type: 'string', required: true }, telemetrySummary: { type: 'object', additionalProperties: true } } },
      render: (_args, value) => [{ type: 'text', text: String(value.report) }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const task = taskKey(exec)
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      await installProbe(browser, session, exec.signal)
      const url = await pageOperationValue(browser, session, { operation: 'url' }, exec.signal).then(text => text.replace(/^"|"$/g, ''))
      const settle = await probe<{ pending?: number; quietMs?: number; readyState?: string }>(browser, session, 'settle', [], exec.signal)
      const consoleRows = await probe<unknown[]>(browser, session, 'read', ['console', '', 100], exec.signal)
      const networkRows = await probe<unknown[]>(browser, session, 'read', ['network', '', 100], exec.signal)
      const dialogRows = await probe<ProbeRow[]>(browser, session, 'read', ['dialogs', '', 5], exec.signal)
      const restricted = state.restrictedByTask.get(task)
      const lines = [
        `session ${session}`,
        `url ${url || '(unknown)'}`,
        `page ${String(settle?.readyState ?? '?')}, ${String(settle?.pending ?? 0)} request(s) in flight, quiet for ${String(settle?.quietMs ?? 0)}ms`,
        `probe installed (console ${consoleRows.length}/100, network ${networkRows.length}/100, dialogs ${dialogRows.length}/5)`,
        restricted === undefined ? 'restricted: no (this task restricted nothing)' : `restricted: ${restricted.length === 0 ? 'everything' : restricted.join(', ')}`,
        state.configRestrictedTo === undefined ? 'deployment allow-list: none' : `deployment allow-list: ${state.configRestrictedTo.join(', ')}`,
        ...webFetchProxyDiagnostics().map(diagnostic => `web_fetch proxy: ${diagnostic}`),
      ]
      const telemetrySummary = readTelemetrySummary() as Record<string, JsonValue> | null | undefined
      return {
        report: lines.join('\n'),
        ...typeof telemetrySummary === 'object' && telemetrySummary !== null ? { telemetrySummary } : {},
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_help',
    description: 'Look up how to use this browser: a short topic index (recipes, locate, wait, batch, code, dialogs, network, verify, recovery, limits, deliver) or one topic\'s text. Use it instead of guessing when a call failed for a reason the error message explains only briefly.',
    parameters: {
      topic: { type: 'string', description: 'One topic name; omit for the index.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: String(value.text) }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args) {
      const topics: Record<string, string> = {
        recipes: 'Common flows: inspect = snapshot(diff after the first) or a11y -> act with dsh_browser_do refs -> wait. Load the interaction group for single click/input/type/fill primitives and the debug group for assert/network evidence. Extract a repeated list = scrape with required/validate, then check validation coverage. Diagnose a failed submit = wait_for_response + network(waterfall when needed) + console. Login = load the auth group, auth/login_status first, exact-origin fill_saved_login only after fresh human approval; CAPTCHA/2FA = request_takeover, then re-read state. Download = load the navigation group, keep its path/bytes/sha256 evidence, then call the delivery/upload tool separately. Shared control = state/diff warn on trusted human input; re-observe before acting on old refs.',
        locate: 'Prefer dsh_browser_find (text, regex, or semantic mode), dsh_browser_a11y (roles, names, states; use selector to scope large pages), or dsh_browser_snapshot (numbered elements), then act with {target:{ref:n}} or {target:{by:"text"|css|xpath, value, index?}}. Ambiguous visible text is refused rather than guessed; use the error candidates to pass index explicitly or narrow with CSS. Elements carry a stable CSS selector when one can be derived.',
        wait: 'dsh_browser_wait waits for text to appear/disappear, a URL or selector, or fixed time, and returns met/missing conditions. Load the debug group for dsh_browser_wait_for_response, which waits for a server answer (that is the "did it submit" wait). dsh_browser_console/network then explain what the page did.',
        batch: 'dsh_browser_do runs several steps in one call. Prefer canonical {action:"click"|"input"|..., target:{ref:n}} steps; mutating steps return compact state.refs after page changes. Intermediate same-page form mutations share one boundary probe; use perStepEffect only when debugging a step. Legacy open/tap/input/select/clear/field/type/key/scroll/back/forward/refresh/sleep_ms/wait_text/wait_gone/wait_url/wait_idle/wait_js/eval/check/snapshot forms also work; check with target/checked toggles a checkbox or radio, while check with selector/text/url/js asserts page state. It stops at the first step that cannot proceed and reports which one; a tap whose target is covered by a cookie banner dismisses the banner first.',
        code: 'dsh_browser_code is an advanced host-side JavaScript worker, not a page object environment. There is no page, browser, document, window or DOM object in the host cell. Use open_url(url), evaluate_page("...page JavaScript string..."), page_info(), list_tabs(), with_tab(tabId, fn), snapshot(), click({ref:3}), type({ref:3}, "text"), wait_for_text(text), fetch_json(url). evaluate_page and wait_until take JavaScript as a string; functions are not serializable. Object.keys(tools) lists callable dsh_browser_* bindings. Use it only for loops, branching, parallel read-only evidence gathering, or repeated extraction that deterministic tools cannot express; print findings as you go and call write_artifact(path, contents) for partial artifacts early.',
        dialogs: 'JavaScript dialogs are answered automatically (default: dismiss). Load the forms group for dsh_browser_dialog, which reports them and can switch to "accept". A dialog from the browser itself (beforeunload, HTTP auth) is not covered — expect a stalled call there and reload.',
        network: 'Load the debug group for dsh_browser_network, which lists fetch/XHR/resource rows. Status 0 means the page never saw a status (aborted, blocked, or a resource-timing row). Only fetch/XHR rows carry a real status. waterfall adds timing/size evidence; format=har returns a HAR-like JSON trace without response bodies.',
        verify: 'Load the debug group for dsh_browser_assert, which asserts selector/text/url/js and returns evidence per assertion. Prefer it over reading a screenshot: "clicked" and "the form accepted it" are different claims, and a retry of an unverified submit can double it.',
        recovery: 'Load the session group for dsh_browser_reset with scope "session", which closes this task\'s browser session without touching others, and the navigation group for dsh_browser_navigate action=refresh, which reloads the page. If a carrier was lost, the page context is gone: re-read the page before continuing, and never re-submit something whose result you did not verify.',
        limits: 'There is no CDP escape hatch and no network interception: the probe sees what the page sees. Load the navigation group for dsh_browser_download; downloads use a directory admission gate. Executing page JavaScript is a settings switch the model cannot lift.',
        deliver: 'The browser saves a file and returns an absolute path; sending it to Feishu drive, Baidu Netdisk or any MCP-connected storage is a separate tool call with that path. Report where it sits locally AND what the upload tool answered, never just one. If the upload tool is missing or fails, keep the local file and say so — do not retry somewhere else silently.',
      }
      if (args.topic === undefined) {
        return { text: `Topics: ${Object.keys(topics).join(', ')}\nAsk for one with topic=<name>.` }
      }
      const text = topics[args.topic]
      if (text === undefined) throw new Error(`dsh_browser_help: unknown topic "${args.topic}" (${Object.keys(topics).join(', ')})`)
      return { text }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_do',
    description: 'Run multiple browser steps in one call, stopping on first failure; batch consecutive actions and their verification into one call instead of spreading them over turns. Prefer canonical steps like {"action":"click","target":{"ref":3}} or {"action":"input","target":{"by":"css","value":"#username"},"value":"tomsmith","mode":"replace"}; legacy steps also work, e.g. {"field": {"target": {"by": "css", "value": "#username"}, "text": "tomsmith"}} and {"tap": {"target": {"by": "css", "value": "button[type=submit]"}}}. target.ref uses the latest snapshot/a11y (fail-closed when stale); mutating steps return compact state.refs on change. Waits return as soon as their condition holds; prefer wait_text/wait_idle/check over blind sleep_ms. A cancelled or timed-out run still reports completed steps.',
    parameters: {
      steps: { type: 'array', items: { oneOf: DO_STEP_SCHEMAS }, required: true, description: 'Steps, in order (max 40). Prefer canonical objects such as {action:"click", target:{ref:3}}; legacy one-key step objects are also accepted.' },
      timeoutMs: { type: 'number', description: 'Budget for the whole batch (default 60000, capped by the tool timeout).' },
      autoDismiss: { type: 'boolean', description: 'Clear a covering banner before a tap (default true).' },
      perStepEffect: { type: 'boolean', description: 'Capture full effect receipts after every step for debugging (default false: intermediate same-page form mutations are coalesced).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          completed: { type: 'number', required: true },
          total: { type: 'number', required: true },
          ok: { type: 'boolean', required: true },
          stoppedAt: { type: 'number' },
          reason: { type: 'string' },
          sideEffectMayHaveHappened: { type: 'boolean' },
          state: { type: 'object', additionalProperties: true },
          log: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true },
        },
      },
      render: (_args, value) => {
        const rows = value.log as ProbeRow[]
        const head = value.ok === true
          ? `${String(value.completed)}/${String(value.total)} steps done.`
          : `Stopped at step ${String(value.stoppedAt)} (${String(value.completed)}/${String(value.total)} done): ${String(value.reason)}`
        const warning = value.ok === false && value.sideEffectMayHaveHappened === true
          ? '\nA step that can change the page already ran: the site may have acted on it. Read the site\'s own record before retrying — do not repeat it on the assumption that it failed.'
          : ''
        const refs = Array.isArray((value.state as { refs?: unknown } | undefined)?.refs) ? (value.state as { refs: Array<{ ref?: unknown; change?: unknown; kind?: unknown; label?: unknown }> }).refs : []
        const lines = [head + warning, ...rows.map(row => `  ${String(row.index)} ${String(row.kind)}: ${String(row.detail)}`)]
        if (refs.length > 0 && !rows.some(row => /; refs e\d/.test(String(row.detail)))) {
          lines.push(`Final refs: ${refs.map(row => `e${String(row.ref)} ${String(row.change ?? 'new')} ${String(row.kind ?? 'element')} "${String(row.label ?? '').slice(0, 40)}"`).join(', ')}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => false, // drives the page; exclusive within a task
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_do', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const steps = Array.isArray(args.steps) ? args.steps as Array<Record<string, unknown>> : []
      if (steps.length === 0) throw new Error('dsh_browser_do: "steps" must be a non-empty array')
      if (steps.length > 40) throw new Error('dsh_browser_do: at most 40 steps per call — split the work')
      const needsScript = steps.some(step => {
        const action = typeof step.action === 'string' ? step.action : ''
        if ('wait_js' in step || 'eval' in step || action === 'wait_js' || action === 'eval') return true
        const check = step.check ?? (action === 'check' ? step : undefined)
        return check !== null && typeof check === 'object' && typeof (check as { js?: unknown }).js === 'string'
      })
      if (needsScript && !executionSnapshotFor(exec, execution).policy.gates.execute) {
        throw new BrowserToolError('browser: running page scripts is switched off in settings (Browser → actions); remove eval/wait_js/check.js steps', 'BROWSER_EXECUTE_DISABLED')
      }
      await installProbe(browser, session, exec.signal)
      const autoDismiss = args.autoDismiss !== false
      const budget = Math.min(args.timeoutMs ?? timeoutMs, maxWaitMs)
      const deadline = Date.now() + budget
      const log: Array<Record<string, JsonValue>> = []
      let latestState: JsonValue | undefined
      const withLatestState = <T extends object>(result: T): T => latestState === undefined ? result : { ...result, state: latestState }
      // Set once a step that can change server state has run. A failure after that point must not
      // read like a failure before it: measured on the first real benchmark run, where a batch died
      // after the form had already been submitted and the message said nothing about it.
      let dispatched = false
      const dispatchable = new Set(['tap', 'key', 'eval', 'back', 'forward', 'refresh'])
      const challengeInputSteps = new Set(['tap', 'input', 'select', 'clear', 'field', 'type', 'key', 'eval', 'check', 'wait_js', 'scroll', 'back', 'forward', 'refresh'])
      const challengeMutationSteps = new Set(['open', ...challengeInputSteps])
      const effectReceiptSteps = new Set(['open', 'tap', 'input', 'select', 'clear', 'field', 'type', 'key', 'scroll', 'back', 'forward', 'refresh', 'eval'])
      const localMutationSteps = new Set(['input', 'field', 'type', 'scroll'])
      const perStepEffect = args.perStepEffect === true
      const kinds: readonly string[] = DO_STEP_KINDS
      const currentUrl = async (): Promise<string | null> => {
        try { return (await pageOperationValue(browser, session, { operation: 'url' }, exec.signal)).replace(/^"|"$/g, '') } catch { return null }
      }
      let previousUrl = await currentUrl()
      let coalescedMutations = false
      const challengeReason = async (when: 'before' | 'after'): Promise<string | undefined> => {
        try {
          const challenge = await browser.detectChallenge(session, exec.signal)
          if (challenge.blocked !== true) return undefined
          return `${when === 'before' ? 'the page is already blocked' : 'the step completed, then the page became blocked'} by ${String(challenge.kind ?? 'a human-verification challenge')}; inspect it or request takeover before further input`
        } catch {
          return undefined
        }
      }

      /** Resolve a target: a string is visible text; an object passes through. */
      const asTarget = (value: unknown): { by?: 'css' | 'text' | 'xpath'; value?: string; index?: number; ref?: unknown } | undefined => {
        if (typeof value === 'string' && value !== '') return { by: 'text', value }
        if (value !== null && typeof value === 'object') {
          const raw = value as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown }
          if (raw.ref !== undefined) return { ref: raw.ref }
          if (typeof raw.value === 'string' && raw.value !== '') {
            const by = raw.by === 'css' || raw.by === 'xpath' || raw.by === 'text' ? raw.by : 'text'
            return { by, value: raw.value, ...typeof raw.index === 'number' ? { index: raw.index } : {} }
          }
        }
        return undefined
      }

      const canonicalStep = (raw: Record<string, unknown>): Record<string, unknown> => {
        const action = typeof raw.action === 'string' ? raw.action : ''
        if (action === '') return raw
        const target = raw.target
        if (action === 'open') return { open: { url: raw.url ?? raw.value } }
        if (action === 'click' || action === 'tap') return { tap: { target } }
        if (action === 'input') return { input: { target, text: raw.text ?? raw.value, mode: raw.mode, selectSuggestion: raw.selectSuggestion, submit: raw.submit, checked: raw.checked, optionValue: raw.optionValue, optionText: raw.optionText, optionIndex: raw.optionIndex } }
        if (action === 'select') return { select: { target, optionValue: raw.optionValue ?? raw.value, optionText: raw.optionText, optionIndex: raw.optionIndex } }
        if (action === 'clear') return { clear: { target } }
        if (action === 'fill' || action === 'set_value') return { field: { target, text: raw.text ?? raw.value } }
        if (action === 'type') return { type: { target, text: raw.text ?? raw.value } }
        if (action === 'key' || action === 'press') return { key: { key: raw.key ?? raw.value } }
        if (action === 'scroll') return { scroll: { deltaY: raw.deltaY } }
        if (action === 'back' || action === 'forward' || action === 'refresh') return { [action]: {} }
        if (action === 'sleep') return { sleep_ms: { ms: raw.ms } }
        if (action === 'wait_text' || action === 'wait_gone') return { [action]: { text: raw.text ?? raw.value } }
        if (action === 'wait_url') return { wait_url: { url: raw.url ?? raw.value } }
        if (action === 'wait_idle') return { wait_idle: {} }
        if (action === 'wait_js') return { wait_js: { script: raw.script ?? raw.js, ...raw.intervalMs !== undefined ? { intervalMs: raw.intervalMs } : {} } }
        if (action === 'eval') return { eval: { script: raw.script ?? raw.js } }
        if (action === 'check') {
          if (raw.target !== undefined || raw.checked !== undefined) return { check: { target, checked: raw.checked } }
          return { check: { ...raw.selector !== undefined ? { selector: raw.selector } : {}, ...raw.text !== undefined ? { text: raw.text } : {}, ...raw.url !== undefined ? { url: raw.url } : {}, ...raw.js !== undefined ? { js: raw.js } : {} } }
        }
        if (action === 'snapshot') return { snapshot: {} }
        return raw
      }
      const usesRefTarget = (step: Record<string, unknown>, kind: string): boolean => {
        if (kind !== 'tap' && kind !== 'input' && kind !== 'field' && kind !== 'type') return false
        const value = step[kind]
        const rawTarget = kind === 'tap'
          ? (value as { target?: unknown } | undefined)?.target ?? value
          : (value as { target?: unknown } | undefined)?.target
        return asTarget(rawTarget)?.ref !== undefined
      }

      for (let index = 0; index < steps.length; index += 1) {
        const step = canonicalStep(steps[index] ?? {})
        const keys = Object.keys(step)
        if (keys.length !== 1 || !kinds.includes(keys[0] as string)) {
          return { ok: false, completed: index, total: steps.length, stoppedAt: index + 1, reason: `step ${index + 1} must have exactly one of: ${kinds.join(', ')}`, log }
        }
        const kind = keys[0] as string
        const value = step[kind]
        const nextStep = index + 1 < steps.length ? canonicalStep(steps[index + 1] ?? {}) : undefined
        const nextKeys = nextStep === undefined ? [] : Object.keys(nextStep)
        const nextKind = nextKeys[0] as string | undefined
        const followedByObservation = nextKind !== undefined && (nextKind === 'check' || nextKind === 'snapshot' || nextKind === 'sleep_ms' || nextKind.startsWith('wait'))
        const followedByInvalidStep = nextStep !== undefined && (nextKeys.length !== 1 || nextKind === undefined || !kinds.includes(nextKind))
        const followedByRefTarget = nextStep !== undefined && nextKind !== undefined && usesRefTarget(nextStep, nextKind)
        const inputSubmits = kind === 'input' && (value as { submit?: unknown })?.submit === true
        const localMutation = localMutationSteps.has(kind) && !inputSubmits
        const boundaryStep = index === steps.length - 1 || !localMutation || followedByObservation || followedByInvalidStep || followedByRefTarget
        const effectPlanned = effectReceiptSteps.has(kind) && (perStepEffect || boundaryStep)
        if (Date.now() > deadline) {
          return { ok: false, completed: index, total: steps.length, stoppedAt: index + 1, reason: `budget of ${Math.round(budget / 1000)}s exhausted`, log }
        }
        if (challengeInputSteps.has(kind)) {
          const blocked = await challengeReason('before')
          if (blocked !== undefined) {
            return { ok: false, completed: index, total: steps.length, stoppedAt: index + 1, reason: blocked, sideEffectMayHaveHappened: dispatched, log }
          }
          if (Date.now() > deadline) {
            return { ok: false, completed: index, total: steps.length, stoppedAt: index + 1, reason: `budget of ${Math.round(budget / 1000)}s exhausted`, log }
          }
        }
        let stepEffectBefore: string | undefined
        try {
          if (effectPlanned) stepEffectBefore = await pageFingerprint(browser, session)
          let detail = 'ok'
          let stepOk = true
          let readbackVerified: boolean | undefined
          let receiptTarget: unknown
          if (kind === 'open') {
            const url = typeof value === 'string' ? value : (value as { url?: unknown })?.url
            if (typeof url !== 'string') throw new Error('open needs a URL string or {url}')
            receiptTarget = url
            await browser.openUrl(session, { url }, exec.signal)
            detail = url
          } else if (kind === 'tap') {
            const requestedTarget = asTarget((value as { target?: unknown })?.target ?? value)
            const resolvedTarget = await resolveTargetRef(browser as never, state, taskKey(exec), session, requestedTarget as never, exec.signal, 'dsh_browser_do')
            if (resolvedTarget === undefined) throw new Error('tap needs a target (text, {by, value, index?}, or {ref})')
            const target = { by: resolvedTarget.by ?? 'css', value: resolvedTarget.value, ...resolvedTarget.index !== undefined ? { index: resolvedTarget.index } : {}, ...resolvedTarget.rootIndex !== undefined ? { rootIndex: resolvedTarget.rootIndex } : {} }
            if (autoDismiss) {
              const rect = await probeLive<{ x?: number; y?: number; described?: string } | null>(browser, session, 'find', [{ [target.by]: target.value, ...target.index !== undefined ? { index: target.index } : {}, ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {} }], exec.signal)
              if (rect && typeof rect.x === 'number' && typeof rect.y === 'number') {
                const cover = await probeLive<{ covers?: string | null; dismiss?: { label?: string; x?: number; y?: number } | null }>(browser, session, 'overlayAt', [rect.x, rect.y], exec.signal)
                if (cover?.dismiss && typeof cover.dismiss.x === 'number' && typeof cover.dismiss.y === 'number') {
                  await browser.click(session, { x: cover.dismiss.x, y: cover.dismiss.y }, exec.signal)
                  detail = `dismissed "${String(cover.dismiss.label)}" first`
                  await pause(150)
                } else if (cover?.covers !== null && cover?.covers !== undefined && cover.covers !== rect.described) {
                  // Measured on the fixture's human gate: a hidden form left the tap hitting `<html>`,
                  // the step reported "ok", and nothing was submitted. A click that cannot land is a
                  // FAILURE, not a note — a silent no-op is the worst result this tool can return.
                  throw new Error(`the target is not reachable: ${String(cover.covers)} is at that point, not ${String(rect.described)} (hidden, or covered by an overlay that cannot be dismissed)`)
                }
              }
            }
            receiptTarget = target
            dispatched = true
            await browser.click(session, { target }, exec.signal)
          } else if (kind === 'input') {
            const spec = value as { target?: unknown; text?: unknown; mode?: unknown; selectSuggestion?: unknown; submit?: unknown; checked?: unknown; optionValue?: unknown; optionText?: unknown; optionIndex?: unknown }
            const inputValue = typeof value === 'string' ? value : (spec?.text ?? (spec as { value?: unknown }).value)
            const requestedTarget = asTarget(spec?.target)
            if (spec?.target !== undefined && requestedTarget === undefined) throw new Error('input target must be visible text, {by, value, index?}, or {ref}')
            const mode = spec?.mode === 'replace' || spec?.mode === 'insert' || spec?.mode === 'append' || spec?.mode === 'key-events' || spec?.mode === 'clear' ? spec.mode : (spec?.selectSuggestion !== undefined || requestedTarget === undefined) ? 'insert' : 'replace'
            const resolvedTarget = requestedTarget === undefined ? undefined : await resolveTargetRef(browser as never, state, taskKey(exec), session, requestedTarget as never, exec.signal, 'dsh_browser_do')
            const target = resolvedTarget && { by: resolvedTarget.by ?? 'css', value: resolvedTarget.value, ...resolvedTarget.index !== undefined ? { index: resolvedTarget.index } : {}, ...resolvedTarget.rootIndex !== undefined ? { rootIndex: resolvedTarget.rootIndex } : {} }
            receiptTarget = target ?? 'active input'
            const explicitSelect = spec?.optionValue !== undefined || spec?.optionText !== undefined || spec?.optionIndex !== undefined
            if (mode === 'clear') {
              if (target === undefined) throw new Error('input mode=clear needs a target')
              const result = await browser.clearField(session, { target }, exec.signal)
              readbackVerified = typeof result?.readbackVerified === 'boolean' ? result.readbackVerified : undefined
              stepOk = result?.readbackVerified !== false
              dispatched = true
              detail = `cleared ${target.value}`
            } else if (typeof spec?.checked === 'boolean' || typeof inputValue === 'boolean') {
              if (spec?.submit === true) throw new Error('input checkbox/radio state does not take submit')
              if (mode !== 'replace') throw new Error('input checked/boolean state applies to mode=replace')
              if (target === undefined) throw new Error('input checkbox/radio state needs a target')
              const desired = typeof spec.checked === 'boolean' ? spec.checked : inputValue === true
              const result = await browser.check(session, { target, checked: desired }, exec.signal)
              stepOk = result.checked === desired
              dispatched = true
              detail = `${target.value} checked=${String(result.checked)}`
            } else if (explicitSelect) {
              if (mode !== 'replace') throw new Error('input select option matchers apply to mode=replace')
              if (target === undefined) throw new Error('input select option needs a target')
              const matcherCount = [spec.optionValue, spec.optionText, spec.optionIndex].filter(option => option !== undefined).length
              if (matcherCount !== 1) throw new Error('input select needs exactly one of optionValue, optionText, or optionIndex')
              const result = await browser.selectOption(session, {
                target,
                ...spec.optionValue !== undefined ? { optionValue: String(spec.optionValue) } : {},
                ...spec.optionText !== undefined ? { optionText: String(spec.optionText) } : {},
                ...typeof spec.optionIndex === 'number' ? { optionIndex: spec.optionIndex } : {},
              }, exec.signal)
              dispatched = true
              detail = `${target.value} ← ${result.text}`
            } else {
              if (!isFillValue(inputValue)) throw new Error('input needs a string, number, or boolean value, checked, one select option matcher, or mode=clear')
              const text = String(inputValue)
              if (mode === 'replace' || mode === 'append') {
                if (target === undefined) throw new Error(`input mode=${mode} needs a target (or use mode=insert/key-events for the focused editable element)`)
                const result = await browser.setValue(session, { target, value: inputValue, ...spec?.submit === true ? { submit: true } : {}, ...mode === 'append' ? { append: true } : {} }, exec.signal)
                readbackVerified = typeof result?.readbackVerified === 'boolean' ? result.readbackVerified : undefined
                stepOk = result?.readbackVerified !== false && (spec?.submit !== true || result?.submitted === true)
                // The setter already fired the page's input/change handlers even when the readback
                // or the submit failed, so a retry must be warned that side effects may have happened.
                dispatched = true
                detail = `${target.value} ← ${result?.sensitive === true ? `<${text.length} characters, hidden>` : text.slice(0, 40)}`
              } else {
                if (spec?.submit === true) throw new Error('input submit applies to mode=replace/append, not insert/key-events')
                const typed = await browser.type(session, { text, keyEvents: mode === 'key-events', ...target !== undefined ? { target } : {} }, exec.signal)
                detail = `${mode}: ${typed?.sensitive === true ? `<${text.length} characters, hidden>` : text.slice(0, 40)}`
                if (typeof spec?.selectSuggestion === 'string' && spec.selectSuggestion !== '') {
                  const suggestion = await selectAutocompleteSuggestion(browser as never, session as never, spec.selectSuggestion, exec.signal)
                  detail += `; selected "${suggestion.label}"`
                }
              }
            }
          } else if (kind === 'select') {
            const spec = value as { target?: unknown; optionValue?: unknown; optionText?: unknown; optionIndex?: unknown }
            const requestedTarget = asTarget(spec?.target)
            const resolvedTarget = await resolveTargetRef(browser as never, state, taskKey(exec), session, requestedTarget as never, exec.signal, 'dsh_browser_do')
            if (resolvedTarget === undefined) throw new Error('select needs a target (text, {by, value, index?}, or {ref})')
            const target = { by: resolvedTarget.by ?? 'css', value: resolvedTarget.value, ...resolvedTarget.index !== undefined ? { index: resolvedTarget.index } : {}, ...resolvedTarget.rootIndex !== undefined ? { rootIndex: resolvedTarget.rootIndex } : {} }
            const matcherCount = [spec?.optionValue, spec?.optionText, spec?.optionIndex].filter(option => option !== undefined).length
            if (matcherCount !== 1) throw new Error('select needs exactly one of optionValue, optionText, or optionIndex')
            receiptTarget = target
            const result = await browser.selectOption(session, {
              target,
              ...spec?.optionValue !== undefined ? { optionValue: String(spec.optionValue) } : {},
              ...spec?.optionText !== undefined ? { optionText: String(spec.optionText) } : {},
              ...typeof spec?.optionIndex === 'number' ? { optionIndex: spec.optionIndex } : {},
            }, exec.signal)
            dispatched = true
            detail = `${target.value} ← ${result.text}`
          } else if (kind === 'clear') {
            const spec = value as { target?: unknown }
            const requestedTarget = asTarget(spec?.target ?? value)
            const resolvedTarget = await resolveTargetRef(browser as never, state, taskKey(exec), session, requestedTarget as never, exec.signal, 'dsh_browser_do')
            if (resolvedTarget === undefined) throw new Error('clear needs a target (text, {by, value, index?}, or {ref})')
            const target = { by: resolvedTarget.by ?? 'css', value: resolvedTarget.value, ...resolvedTarget.index !== undefined ? { index: resolvedTarget.index } : {}, ...resolvedTarget.rootIndex !== undefined ? { rootIndex: resolvedTarget.rootIndex } : {} }
            receiptTarget = target
            const result = await browser.clearField(session, { target }, exec.signal)
            readbackVerified = typeof result?.readbackVerified === 'boolean' ? result.readbackVerified : undefined
            stepOk = result?.readbackVerified !== false
            dispatched = true
            detail = `cleared ${target.value}`
          } else if (kind === 'field') {
            const spec = value as { target?: unknown; text?: unknown }
            const requestedTarget = asTarget(spec?.target)
            const resolvedTarget = await resolveTargetRef(browser as never, state, taskKey(exec), session, requestedTarget as never, exec.signal, 'dsh_browser_do')
            if (resolvedTarget === undefined || typeof spec?.text !== 'string') throw new Error('field needs {target, text}; target may use {ref}')
            const target = { by: resolvedTarget.by ?? 'css', value: resolvedTarget.value, ...resolvedTarget.index !== undefined ? { index: resolvedTarget.index } : {}, ...resolvedTarget.rootIndex !== undefined ? { rootIndex: resolvedTarget.rootIndex } : {} }
            receiptTarget = target
            const result = await browser.setValue(session, { target, value: spec.text }, exec.signal)
            readbackVerified = typeof result?.readbackVerified === 'boolean' ? result.readbackVerified : undefined
            detail = `${target.value} ← ${result?.sensitive === true ? `<${spec.text.length} characters, hidden>` : spec.text.slice(0, 40)}`
          } else if (kind === 'type') {
            const spec = value as { target?: unknown; text?: unknown }
            const text = typeof value === 'string' ? value : spec?.text
            if (typeof text !== 'string') throw new Error('type needs a text string or {text}')
            const requestedTarget = asTarget(spec?.target)
            if (spec?.target !== undefined && requestedTarget === undefined) throw new Error('type target must be visible text, {by, value, index?}, or {ref}')
            const resolvedTarget = requestedTarget === undefined ? undefined : await resolveTargetRef(browser as never, state, taskKey(exec), session, requestedTarget as never, exec.signal, 'dsh_browser_do')
            const target = resolvedTarget && { by: resolvedTarget.by ?? 'css', value: resolvedTarget.value, ...resolvedTarget.index !== undefined ? { index: resolvedTarget.index } : {}, ...resolvedTarget.rootIndex !== undefined ? { rootIndex: resolvedTarget.rootIndex } : {} }
            receiptTarget = target ?? 'active input'
            const typed = await browser.type(session, { text, ...target !== undefined ? { target } : {} }, exec.signal)
            detail = typed?.sensitive === true ? `<${text.length} characters, hidden>` : text.slice(0, 40)
          } else if (kind === 'key') {
            const key = typeof value === 'string' ? value : (value as { key?: unknown })?.key
            if (typeof key !== 'string') throw new Error('key needs a key name or {key}')
            receiptTarget = key
            dispatched = true
            await browser.key(session, { key: key as never }, exec.signal)
            detail = key
          } else if (kind === 'scroll') {
            const deltaY = typeof value === 'number' ? value : Number((value as { deltaY?: unknown })?.deltaY ?? Number.NaN)
            if (!Number.isFinite(deltaY)) throw new Error('scroll needs a number or {deltaY}')
            receiptTarget = { deltaY }
            await browser.scroll(session, { deltaY }, exec.signal)
            detail = String(deltaY)
          } else if (kind === 'back' || kind === 'forward' || kind === 'refresh') {
            assertAllowed(state, 'dsh_browser_navigate', taskKey(exec), `dsh_browser_${kind}`)
            receiptTarget = kind === 'refresh' ? 'page' : 'history'
            if (kind === 'back') await browser.back(session, exec.signal)
            else if (kind === 'forward') await browser.forward(session, exec.signal)
            else await browser.reload(session, exec.signal)
            detail = kind
          } else if (kind === 'sleep_ms') {
            const requestedMs = typeof value === 'number' ? value : (value as { ms?: unknown })?.ms
            if (typeof requestedMs !== 'number' || !Number.isFinite(requestedMs) || requestedMs < 0) throw new Error('sleep_ms needs a non-negative number or {ms}')
            const ms = Math.min(requestedMs, 10_000)
            await pause(ms)
            detail = `${ms}ms`
          } else if (kind === 'wait_text' || kind === 'wait_gone') {
            const want = typeof value === 'string' ? value : (value as { text?: unknown })?.text
            if (typeof want !== 'string') throw new Error('wait_text/wait_gone need text or {text}')
            const found = await poll(async () => {
              const present = (await pageOperationValue(browser, session, { operation: 'text', text: want }, exec.signal)) === 'true'
              return (kind === 'wait_text' ? present : !present) ? true : undefined
            }, Math.max(1_000, Math.min(deadline - Date.now(), 30_000)))
            if (found === undefined) throw new Error(`timed out waiting for "${want}" to be ${kind === 'wait_text' ? 'present' : 'gone'}`)
            detail = want
          } else if (kind === 'wait_url') {
            const want = typeof value === 'string' ? value : (value as { url?: unknown })?.url
            if (typeof want !== 'string') throw new Error('wait_url needs a URL fragment or {url}')
            const budget = Math.max(1_000, Math.min(deadline - Date.now(), 30_000))
            const hit = await poll(async () => {
              const href = (await pageOperationValue(browser, session, { operation: 'url' }, exec.signal)).replace(/^"|"$/g, '')
              return href.includes(want) ? href : undefined
            }, budget)
            if (hit === undefined) throw new Error(`timed out waiting for the URL to contain "${want}"`)
            detail = hit
          } else if (kind === 'wait_idle') {
            const idle = await poll(async () => {
              const settle = await probeLive<{ pending?: number; longPollPending?: number; quietMs?: number; readyState?: string }>(browser, session, 'settle', [], exec.signal)
              const quiet = Number(settle?.quietMs ?? 0)
              return Number(settle?.pending ?? 0) === 0 && quiet >= 300 ? settle : undefined
            }, Math.max(1_000, Math.min(deadline - Date.now(), 30_000)))
            if (idle === undefined) throw new Error('timed out waiting for the page to go quiet')
            detail = `quiet for ${String(idle.quietMs)}ms${Number(idle.longPollPending ?? 0) > 0 ? ` (${String(idle.longPollPending)} long-poll request(s) ignored)` : ''}`
          } else if (kind === 'wait_js') {
            const spec = typeof value === 'string' ? { script: value } : value as { script?: unknown; intervalMs?: unknown }
            if (typeof spec?.script !== 'string') throw new Error('wait_js needs a script string or {script, intervalMs}')
            const script = spec.script
            const interval = Math.min(Math.max(Number(spec.intervalMs ?? 200) || 200, 50), 5_000)
            let last = 'nothing yet'
            const started = Date.now()
            const hit = await poll(async () => {
              let raw: string
              try { raw = await pageValue(browser, session, script, exec.signal) } catch (error) {
                last = error instanceof Error ? error.message : String(error)
                return undefined
              }
              last = raw
              let parsed: unknown
              try { parsed = JSON.parse(raw) } catch { parsed = raw }
              return parsed ? raw : undefined
            }, Math.max(0, deadline - Date.now()), interval)
            if (hit === undefined) throw new Error(`timed out after ${Date.now() - started}ms waiting for the script to return a truthy value; last result: ${last.slice(0, 200)}`)
            const url = await currentUrl()
            const pageChanged = url !== null && previousUrl !== null ? url !== previousUrl : null
            log.push({ index: index + 1, kind, detail: hit.slice(0, 80), value: hit, done: true, pageChanged, url, reason: null })
            previousUrl = url
            continue
          } else if (kind === 'eval') {
            const script = typeof value === 'string' ? value : (value as { script?: unknown })?.script
            if (typeof script !== 'string') throw new Error('eval needs a script string or {script}')
            dispatched = true
            const text = await pageValue(browser, session, script, exec.signal)
            detail = text.slice(0, 80)
          } else if (kind === 'check') {
            const spec = value as { target?: unknown; checked?: unknown }
            if (spec?.target !== undefined || typeof spec?.checked === 'boolean') {
              const requestedTarget = asTarget(spec.target)
              const resolvedTarget = await resolveTargetRef(browser as never, state, taskKey(exec), session, requestedTarget as never, exec.signal, 'dsh_browser_do')
              if (resolvedTarget === undefined) throw new Error('check needs a target (text, {by, value, index?}, or {ref}) when toggling a checkbox/radio; use selector/text/url/js for an assertion')
              const target = { by: resolvedTarget.by ?? 'css', value: resolvedTarget.value, ...resolvedTarget.index !== undefined ? { index: resolvedTarget.index } : {}, ...resolvedTarget.rootIndex !== undefined ? { rootIndex: resolvedTarget.rootIndex } : {} }
              const desired = spec.checked !== false
              receiptTarget = target
              const result = await browser.check(session, { target, checked: desired }, exec.signal)
              stepOk = result.checked === desired
              dispatched = true
              detail = `${target.value} checked=${String(result.checked)}`
            } else {
              const result = await runChecks(browser, session, value as { selector?: string; text?: string; url?: string; js?: string }, exec.signal)
              if (!result.pass) {
                const failed = result.checks.filter(check => !check.pass).map(check => `${check.kind}: ${check.expected} → ${check.actual}`)
                throw new Error(`check failed (${failed.join('; ')})`)
              }
              detail = `${result.checks.length} check(s) passed`
            }
          } else if (kind === 'snapshot') {
            const snapshot = await browser.snapshot(session, exec.signal)
            const projected = { url: snapshot.url, ...snapshot.title !== undefined ? { title: snapshot.title } : {}, elements: snapshot.elements.map(el => projectElement(el)) }
            const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, exec.signal).catch(() => undefined)
            rememberObservationRefs(state, taskKey(exec), session, projected.url, 'snapshot', snapshot.elements, epoch, undefined, snapshot.mutationGeneration)
            latestState = undefined
            const text = formatSnapshot({ ...projected, truncated: snapshot.truncated, ...snapshot.blank !== undefined ? { blank: snapshot.blank } : {}, ...snapshot.note !== undefined ? { note: snapshot.note } : {}, ...snapshot.canvas !== undefined ? { canvas: snapshot.canvas } : {} }, {})
            detail = text.length <= 4000 ? text : `${text.slice(0, 4000)}\n(snapshot step truncated; call dsh_browser_snapshot for the full ref list)`
          }
          if (dispatchable.has(kind)) dispatched = true
          const effectNeeded = effectReceiptSteps.has(kind) && (effectPlanned || !stepOk)
          const effect: Record<string, JsonValue> = effectNeeded
            ? await interactionEffect(browser, state, exec, session, stepEffectBefore, { ok: stepOk, action: kind, target: receiptTarget === undefined ? null : receiptTarget as never }, exec.signal, { forceSnapshot: coalescedMutations || !stepOk })
            : {}
          if (effectNeeded) coalescedMutations = false
          else if (effectReceiptSteps.has(kind)) coalescedMutations = true
          if (effect.state !== undefined) latestState = effect.state
          const finalLogStep = perStepEffect || !stepOk || index === steps.length - 1
          const effectForLog = { ...effect }
          if (!finalLogStep) delete effectForLog.state
          const url = typeof effect.url === 'string'
            ? effect.url
            : effectNeeded || !effectReceiptSteps.has(kind) || !stepOk
              ? await currentUrl()
              : previousUrl
          const pageChanged = typeof effect.pageChanged === 'boolean' ? effect.pageChanged : url !== null && previousUrl !== null ? url !== previousUrl : null
          const fullReceiptDetail = Object.keys(effect).length === 0 ? '' : effectText(effect).trim()
          const receiptDetail = finalLogStep ? fullReceiptDetail : fullReceiptDetail.replace(/; refs .*$/, '')
          log.push({ index: index + 1, kind, detail: receiptDetail === '' ? detail : `${detail}; ${receiptDetail}`, ...effectForLog, ...readbackVerified !== undefined ? { readbackVerified } : {}, done: stepOk, pageChanged, url, reason: stepOk ? null : 'the requested input mutation did not complete' })
          previousUrl = url
          const blocked = challengeMutationSteps.has(kind) && (perStepEffect || boundaryStep || !stepOk)
            ? await challengeReason('after')
            : undefined
          if (!stepOk) {
            return withLatestState({ ok: false, completed: index, total: steps.length, stoppedAt: index + 1, reason: 'the requested input mutation did not complete', sideEffectMayHaveHappened: dispatched, log })
          }
          if (blocked !== undefined) {
            return withLatestState({ ok: false, completed: index + 1, total: steps.length, stoppedAt: index + 1, reason: blocked, sideEffectMayHaveHappened: true, log })
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          let failureEffect: Record<string, JsonValue> = {}
          if (effectReceiptSteps.has(kind)) {
            try {
              failureEffect = await interactionEffect(browser, state, exec, session, stepEffectBefore, { ok: false, action: kind, target: null }, exec.signal, { forceSnapshot: true })
              coalescedMutations = false
              if (failureEffect.state !== undefined) latestState = failureEffect.state
            } catch { /* keep the original step failure as the result */ }
          }
          if (challengeMutationSteps.has(kind)) await challengeReason('after')
          const url = typeof failureEffect.url === 'string' ? failureEffect.url : await currentUrl()
          const pageChanged = url !== null && previousUrl !== null ? url !== previousUrl : null
          previousUrl = url
          return withLatestState({
            ok: false,
            completed: index,
            total: steps.length,
            stoppedAt: index + 1,
            reason,
            sideEffectMayHaveHappened: dispatched,
            log: [...log, { index: index + 1, kind, detail: `failed: ${reason}`, ...failureEffect, done: false, pageChanged, url, reason }],
          })
        }
      }
      return withLatestState({ ok: true, completed: steps.length, total: steps.length, log })
    },
  }))

  return tools
}

const isReadMethod = (method: unknown): boolean => method === undefined || /^(GET|HEAD)$/i.test(String(method))

/** What dsh_browser_data_sources finds; rows are the probe's own, kept loose. */
export interface DataSources {
  readonly url: string
  readonly embedded: readonly { name: string; bytes: number; parsed?: boolean; keys?: readonly string[]; arrays?: readonly { path: string; length: number }[] }[]
  readonly apis: readonly { method: string; url: string; status: number; type?: string; calls?: number; endpoint?: number }[]
  readonly resources: readonly { url: string; initiator?: string; bytes?: number }[]
  readonly declared: readonly { from: string; url: string }[]
}

/** The compact text form: one line per source, so the answer stays around 1-2 KB. */
export function formatDataSources(found: DataSources): string {
  const kb = (bytes: number | undefined): string => bytes === undefined || bytes <= 0 ? '' : bytes < 1024 ? ` ${bytes} B` : ` ${(bytes / 1024).toFixed(1)} KB`
  const lines: string[] = []
  if (found.embedded.length > 0) {
    lines.push('Embedded state:')
    for (const item of found.embedded) {
      const keys = item.keys !== undefined && item.keys.length > 0 ? ` keys: ${item.keys.join(', ')}` : item.parsed === false ? ' (not JSON)' : ''
      const arrays = item.arrays !== undefined && item.arrays.length > 0 ? `; arrays: ${item.arrays.map(row => `${row.path} (${row.length})`).join(', ')}` : ''
      lines.push(`  ${item.name}${kb(item.bytes)}${keys}${arrays}`)
    }
  }
  if (found.apis.length > 0) {
    lines.push('APIs the page called:')
    for (const row of found.apis) lines.push(`  ${row.endpoint !== undefined && row.endpoint > 0 ? `[#${row.endpoint}] ` : ''}${row.method} ${row.status}${row.type ? ` ${row.type}` : ''}${row.calls !== undefined && row.calls > 1 ? ` ×${row.calls}` : ''} ${row.url}`)
  }
  if (found.resources.length > 0) {
    lines.push('Data-like resources (resource timing, includes requests before the probe):')
    for (const row of found.resources) lines.push(`  ${row.initiator ?? ''}${kb(row.bytes)} ${row.url}`.replace(/^ {2} /, '  '))
  }
  if (found.declared.length > 0) {
    lines.push('Declared endpoints:')
    for (const row of found.declared) lines.push(`  ${row.from} ${row.url}`)
  }
  return lines.length === 0
    ? `No embedded state, JSON APIs or declared endpoints found on ${found.url}; read the DOM.`
    : lines.join('\n')
}
