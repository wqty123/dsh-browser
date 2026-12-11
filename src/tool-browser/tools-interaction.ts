/**
 * Interaction tools: click, type, key, scroll, forms, drag, hover, upload, download and delivery.
 * @module dsh-browser/tool-browser/tools-interaction
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { assertAllowed, type ExecAgent, agentOf, taskKey, ensureSession, executionSnapshotFor, type ToolScope, type ToolDefinition } from './state.ts'
import { effectProperties, pageFingerprint, effectText, mutationReceipt, receiptUrl, pageOperationValue, installProbe, probe, pause, type ProbeRow } from './probe-client.ts'
import { executeDownloadHandoff, planDownloadHandoff } from './download-handoff.ts'
import { createHash, randomUUID } from 'node:crypto'
import { resolveTargetRef } from './refs.ts'
import { interactionEffect } from './interaction-effect.ts'
import { selectAutocompleteSuggestion } from './autocomplete.ts'
import { codedError } from './errors.ts'
import { inputTool } from './tools-input.ts'
import { isFillValue, parseFillValue } from './form-values.ts'
import { targetIndex, targetParam, targetEcho, readbackWarning } from './target-param.ts'


/**
 * Define this module's tools for one apply.
 * @param scope - the apply's context, settings and per-apply state.
 * @returns the tool definitions, for the entry to register.
 */

export function interactionTools(scope: ToolScope): ToolDefinition[] {
  const { ctx, state, execution, timeoutMs, maxFillFields } = scope
  const tools: ToolDefinition[] = []

  const uploadLimit = 20 * 1024 * 1024
  const uploadMime = (resolved: string, explicit?: string): string => {
    const guess: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.zip': 'application/zip' }
    const extension = resolved.slice(resolved.lastIndexOf('.')).toLowerCase()
    return explicit ?? guess[extension] ?? 'application/octet-stream'
  }
  const readUploadFile = async (path: string, exec: Parameters<ToolDefinition['execute']>[1], toolName: string, explicitMime?: string): Promise<{ resolvedPath: string; name: string; mime: string; size: number; sha256: string; bytes: Buffer }> => {
    const { open, realpath, stat } = await import('node:fs/promises')
    const { resolve, relative, isAbsolute, extname, basename, sep } = await import('node:path')
    if (!isAbsolute(path)) throw new Error(`${toolName}: path must be absolute`)
    const agent = agentOf(exec) as (ExecAgent & { session?: { header?: { cwd?: string } } }) | undefined
    const directory = (agent?.ctx?.get?.('workingDirectory') ?? ctx.get('workingDirectory')) as { ensure(agent: unknown, signal?: AbortSignal): Promise<string> } | undefined
    const workspacePath = directory && agent ? await directory.ensure(agent, exec.signal) : agent?.session?.header?.cwd ?? process.cwd()
    if (!isAbsolute(workspacePath)) throw new Error(`${toolName}: the task workspace must be absolute`)
    const workspace = await realpath(workspacePath)
    const resolvedPath = await realpath(resolve(path))
    const offset = relative(workspace, resolvedPath)
    if (offset === '..' || offset.startsWith('..' + sep) || isAbsolute(offset)) throw new Error(`${toolName}: refusing to read a file outside the task workspace`)
    const expected = await stat(resolvedPath)
    if (!expected.isFile()) throw new Error(`${toolName}: path must name a regular file`)
    if (expected.size > uploadLimit) throw new Error(`${toolName}: file is over the 20 MB limit`)
    const file = await open(resolvedPath, 'r')
    try {
      const opened = await file.stat()
      if (opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size !== expected.size || !opened.isFile() || await realpath(resolve(path)) !== resolvedPath) throw new Error(`${toolName}: file changed while opening; retry`)
      const chunks: Buffer[] = []
      let length = 0
      for await (const chunk of file.createReadStream({ autoClose: false, start: 0, end: uploadLimit, signal: exec.signal })) {
        length += chunk.length
        if (length > uploadLimit) throw new Error(`${toolName}: file grew over the 20 MB limit`)
        chunks.push(chunk as Buffer)
      }
      const after = await file.stat()
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || length !== opened.size || await realpath(resolve(path)) !== resolvedPath) throw new Error(`${toolName}: file changed while reading; retry`)
      const bytes = Buffer.concat(chunks, length)
      return { resolvedPath, name: basename(resolvedPath), mime: uploadMime(extname(resolvedPath), explicitMime), size: length, sha256: createHash('sha256').update(bytes).digest('hex'), bytes }
    } finally {
      await file.close()
    }
  }
  const grantForFile = (read: { resolvedPath: string; name: string; mime: string; size: number; sha256: string }, session: string) => ({
    id: `f${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    resolvedPath: read.resolvedPath,
    pathHash: createHash('sha256').update(read.resolvedPath).digest('hex'),
    name: read.name,
    size: read.size,
    sha256: read.sha256,
    mime: read.mime,
    createdAt: Date.now(),
    session,
    uses: 0,
  })
  const grantEvidence = (grant: { id: string; pathHash: string; name: string; size: number; sha256: string; approvedOrigin?: string; uses: number }) => ({
    fileId: grant.id, pathHash: grant.pathHash, name: grant.name, size: grant.size, sha256: grant.sha256,
    ...grant.approvedOrigin !== undefined ? { approvedOrigin: grant.approvedOrigin } : {}, uses: grant.uses,
  })
  tools.push(defineTool({
    name: 'dsh_browser_execute',
    description: 'Execute JavaScript in the current page context. This is a gated legacy/debug escape hatch, not the primary path. Prefer deterministic tools, dsh_browser_do, or dsh_browser_code helpers; use it only when no deterministic tool can express the operation. A single evaluation cannot cross a document navigation: split navigation/clicking from post-navigation extraction. Returns the evaluation result by value, or the exception text; string results are capped at 50000 characters with explicit truncation evidence.',
    parameters: {
      script: { type: 'string', required: true, description: 'The JavaScript expression to evaluate in the page context.' },
      args: { type: 'array', items: { type: 'string' }, description: 'Optional arguments injected into the script scope as arguments[0..n].' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          value: { type: 'string' },
          exception: { type: 'string' },
          truncated: { type: 'boolean' },
          valueChars: { type: 'number' },
          ...effectProperties,
        },
      },
      // A return value is whatever the page produced, and `document.body.outerHTML` measured
      // 157,350 characters — ~39-52k tokens from one call. Bounded, with the cut stated so the
      // caller knows to narrow the expression rather than the value being silently short.
      render: (_args, value) => {
        if (!value.ok) return [{ type: 'text', text: `Exception: ${value.exception}` }]
        const rendered = String(value.value ?? '')
        const cap = 50_000
        const total = typeof value.valueChars === 'number' ? value.valueChars : rendered.length
        const text = value.truncated === true
          ? `Result: ${rendered}\n(result truncated at ${cap} of ${total} characters — return a smaller value, or write it with dsh_browser_execute + a variable)`
          : `Result: ${rendered}`
        return [{ type: 'text', text }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => false, // page JS can be stateful
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_execute', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const before = await pageFingerprint(browser, session)
      const result = await browser.execute(session, {
        script: args.script,
        args: args.args ?? [],
      }, exec.signal)
      const effect = await interactionEffect(browser, state, exec, session, before, { ok: result.ok === true, action: 'execute', target: 'page' }, exec.signal)
      if (result.ok) {
        const raw = result.value
        const serialized = typeof raw === 'string' ? raw : JSON.stringify(raw ?? null)
        const cap = 50_000
        return {
          ...effect,
          value: serialized.length > cap ? serialized.slice(0, cap) : serialized,
          ...serialized.length > cap ? { truncated: true, valueChars: serialized.length } : {},
        }
      }
      return { ...effect, exception: result.exception }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_click',
    description: 'Click an element by ref (for example e12), selector, text, or XPath. Use refs from the latest snapshot/a11y when available; use x/y coordinates only for screenshot-derived or canvas targets. Do not click a native <select> to open it and then click options: use dsh_browser_select or dsh_browser_fill directly. The element is located in the DOM, scrolled into view, and clicked at its centre. Provide exactly one of target or x/y.',
    parameters: {
      target: {
        type: 'object',
        additionalProperties: false,
        properties: {
          by: { type: 'string', enum: ['css', 'text', 'xpath'], description: 'Locator kind (default css). text matches visible text or accessible labels, exact first then contains; multiple visible logical matches are refused unless index explicitly chooses one.' },
          value: { type: 'string', description: 'The CSS selector, visible text, or XPath expression. Omit when ref is passed.' },
          index: { type: 'number', description: '0-based index explicitly choosing among multiple matches (CSS/XPath default 0).' },
          ref: { type: 'json', description: 'Element reference printed by the latest dsh_browser_snapshot/a11y/find/locate (for example e3, ref=e3, [ref=3], or 3). Do not combine with by/value.' },
        },
        description: 'Element to click, preferably as a ref from the latest snapshot/a11y/find/locate; css/text/xpath are explicit fallbacks.',
      },
      x: { type: 'number', description: 'Viewport x coordinate (CSS px), taken from a dsh_browser_screenshot read by a vision model. Prefer a ref or role target — it works without image input.' },
      y: { type: 'number', description: 'Viewport y coordinate (CSS px), taken from the same screenshot as x.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { clicked: { type: 'boolean', required: true }, ...effectProperties } },
      // Dispatched, not done: the click events landed, but whether the page acted on them is
      // exactly what the effect evidence after it is for. The target echo and page URL keep the
      // receipt readable without a second observation call.
      render: (args, value) => [{ type: 'text', text: value.clicked ? `Click dispatched${targetEcho(args.target, args.x, args.y)}.${typeof value.url === 'string' ? ` Page: ${value.url}.` : ''}` + effectText(value) : 'Click dispatch failed.' }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_click', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      const session = await ensureSession(browser, state, key, agentOf(exec))
      const target = await resolveTargetRef(browser as never, state, key, session, args.target as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown } | undefined, exec.signal, 'dsh_browser_click')
      // A target whose value is empty is a caller mistake, not a request to fall back.
      // Degrading silently sent typed text to whatever held focus — possibly a password
      // field — or dropped the semantic target in favour of coordinates.
      if (target !== undefined && typeof target.value === 'string' && target.value === '') {
        throw codedError('dsh_browser_click:invalid_target: target.value is empty; pass a css selector, visible text or XPath, or omit target entirely to use x/y', 'BROWSER_CLICK_INVALID_TARGET', 'invalid_target')
      }
      const index = targetIndex(target)
      const before = await pageFingerprint(browser, session)
      if (target !== undefined && typeof target.value === 'string' && target.value !== '') {
        await browser.click(session, {
          target: {
            by: (target.by === 'text' || target.by === 'xpath' ? target.by : 'css') as 'css' | 'text' | 'xpath',
            value: target.value,
            ...index !== undefined ? { index } : {}, ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {},
          },
        }, exec.signal)
      } else {
        if (typeof args.x !== 'number' || typeof args.y !== 'number') {
          throw codedError('dsh_browser_click:missing_target: provide a target (css/text/xpath) or x/y coordinates', 'BROWSER_CLICK_MISSING_TARGET', 'missing_target')
        }
        await browser.click(session, { x: args.x, y: args.y }, exec.signal)
      }
      return { clicked: true, ...await interactionEffect(browser, state, exec, session, before, { action: 'click', target: args.target ?? (typeof args.x === 'number' ? { x: args.x, y: args.y ?? 0 } : null) }, exec.signal) }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_click_sequence',
    description: 'Click many points in order, in one call. Use this instead of repeated dsh_browser_click when a page needs a run of coordinate clicks — a canvas board, a map, a drawing surface. Each point is clicked with the same real input sequence the single click uses; between points the call waits intervalMs (default 40 ms), which is what stops a page from reading two presses as a double click. Stops at the first point that fails and says where, so a run that half-landed is reported rather than looking complete.',
    parameters: {
      points: {
        type: 'array',
        required: true,
        description: 'Points to click, in order, in viewport CSS pixels — the same space dsh_browser_screenshot reports.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            x: { type: 'number', required: true, description: 'Viewport x in CSS px.' },
            y: { type: 'number', required: true, description: 'Viewport y in CSS px.' },
          },
        },
      },
      intervalMs: { type: 'number', description: 'Milliseconds between points (default 40).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          clicked: { type: 'number', required: true, description: 'How many points landed.' },
          ...effectProperties,
          failedAt: { type: 'number', description: 'Index of the point that failed, when one did.' },
          error: { type: 'string', description: 'Why that point failed.' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.failedAt === undefined
          ? `Clicked ${String(value.clicked)} point(s).` + effectText(value)
          : `Clicked ${String(value.clicked)} point(s), then stopped at index ${String(value.failedAt)}: ${String(value.error ?? 'unknown')}`,
      }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_click_sequence', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const points = Array.isArray(args.points) ? args.points : []
      const intervalMs = typeof args.intervalMs === 'number' ? args.intervalMs : undefined
      const before = await pageFingerprint(browser, session)
      const result = await browser.clickSequence(session, { points, ...intervalMs === undefined ? {} : { intervalMs } })
      return { ...result, ...await interactionEffect(browser, state, exec, session, before, { ok: result.failedAt === undefined, action: 'click', target: points.map(point => [point.x, point.y]) }, exec.signal) }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_type',
    description: 'Legacy keyboard-input primitive; prefer dsh_browser_input for new calls. Type text into the focused editable element, or focus a target first. All characters except the final one are inserted at the caret in one batch; the final character is sent as key events so autocomplete and keyboard handlers fire; use fill or set_value to replace a targeted field value. Returns readback verification when available.',
    parameters: {
      text: { type: 'string', required: true, description: 'The text to insert.' },
      selectSuggestion: { type: 'string', description: 'Optional visible autocomplete suggestion text. After typing, wait briefly and click exactly one matching option/menuitem/list item/calendar cell; absence or ambiguity fails closed after the text insertion.' },
      target: {
        type: 'object',
        additionalProperties: false,
        properties: {
          by: { type: 'string', enum: ['css', 'text', 'xpath'], description: 'Locator kind (default css).' },
          value: { type: 'string', description: 'The CSS selector, visible text, or XPath expression. Omit when ref is passed.' },
          index: { type: 'number', description: '0-based index of the match (default 0).' },
          ref: { type: 'json', description: 'Element reference printed by the latest dsh_browser_snapshot/a11y/find/locate (for example e3, ref=e3, [ref=3], or 3). Do not combine with by/value.' },
        },
        description: 'Focus this element first, then type; locate it by snapshot/a11y ref or css/text/xpath.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { typed: { type: 'boolean', required: true }, method: { type: 'string' }, readbackVerified: { type: 'boolean' }, readbackMismatch: { type: 'string' }, valueMatches: { type: 'boolean' }, actualValue: { type: 'string' }, suggestionSelected: { type: 'string' }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: value.typed ? `Typed ${String(_args.text).length} chars (outcome unverified).${typeof value.suggestionSelected === 'string' ? ` Selected suggestion "${String(value.suggestionSelected)}".` : ''}${value.readbackVerified === false ? readbackWarning(value.readbackMismatch) : value.readbackVerified === true ? ' Readback verified.' : ''}${typeof value.actualValue === 'string' ? ` actual="${String(value.actualValue).slice(0, 80)}"` : ''}` + effectText(value) : 'Type dispatch failed.' }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_type', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      const session = await ensureSession(browser, state, key, agentOf(exec))
      const target = await resolveTargetRef(browser as never, state, key, session, args.target as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown } | undefined, exec.signal, 'dsh_browser_type')
      // A target whose value is empty is a caller mistake, not a request to fall back.
      // Degrading silently sent typed text to whatever held focus — possibly a password
      // field — or dropped the semantic target in favour of coordinates.
      if (target !== undefined && typeof target.value === 'string' && target.value === '') {
        throw codedError('dsh_browser_type:invalid_target: target.value is empty; pass a css selector, visible text or XPath, or omit target entirely to type into the focused editable element', 'BROWSER_TYPE_INVALID_TARGET', 'invalid_target')
      }
      const index = targetIndex(target)
      const before = await pageFingerprint(browser, session)
      if (target !== undefined && typeof target.value === 'string' && target.value !== '') {
        const typed = await browser.type(session, {
          text: args.text,
          target: {
            by: (target.by === 'text' || target.by === 'xpath' ? target.by : 'css') as 'css' | 'text' | 'xpath',
            value: target.value,
            ...index !== undefined ? { index } : {}, ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {},
          },
        }, exec.signal)
        const suggestion = typeof args.selectSuggestion === 'string' && args.selectSuggestion !== '' ? await selectAutocompleteSuggestion(browser as never, session as never, args.selectSuggestion, exec.signal) : undefined
        return { typed: true, method: 'batch-insert+final-key-events', ...typed?.readbackVerified !== undefined ? { readbackVerified: typed.readbackVerified, valueMatches: typed.readbackVerified } : {}, ...typeof typed?.readbackMismatch === 'string' ? { readbackMismatch: typed.readbackMismatch } : {}, ...typeof typed?.actualValue === 'string' ? { actualValue: typed.actualValue } : {}, ...suggestion !== undefined ? { suggestionSelected: suggestion.label } : {}, ...await interactionEffect(browser, state, exec, session, before, { action: 'type', target }, exec.signal) }
      }
      const typed = await browser.type(session, { text: args.text }, exec.signal)
      const suggestion = typeof args.selectSuggestion === 'string' && args.selectSuggestion !== '' ? await selectAutocompleteSuggestion(browser as never, session as never, args.selectSuggestion, exec.signal) : undefined
      return { typed: true, method: 'batch-insert+final-key-events', ...typed?.readbackVerified !== undefined ? { readbackVerified: typed.readbackVerified, valueMatches: typed.readbackVerified } : {}, ...typeof typed?.readbackMismatch === 'string' ? { readbackMismatch: typed.readbackMismatch } : {}, ...typeof typed?.actualValue === 'string' ? { actualValue: typed.actualValue } : {}, ...suggestion !== undefined ? { suggestionSelected: suggestion.label } : {}, ...await interactionEffect(browser, state, exec, session, before, { action: 'type', target }, exec.signal) }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_scroll',
    description: 'Scroll the current page: by pixel deltas (deltaX/deltaY), to a CSS selector\'s element, or to the top/bottom. Use to reveal below-the-fold content before snapshotting or clicking.',
    parameters: {
      deltaX: { type: 'number', description: 'Horizontal scroll delta in CSS pixels; positive scrolls right, negative scrolls left.' },
      deltaY: { type: 'number', description: 'Vertical scroll delta in CSS pixels; positive scrolls down, negative scrolls up.' },
      selector: { type: 'string', description: 'Scroll the element matching this CSS selector into view.' },
      toTop: { type: 'boolean', description: 'Scroll to the top of the page.' },
      toBottom: { type: 'boolean', description: 'Scroll to the bottom of the page.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { scrolled: { type: 'boolean', required: true }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: value.scrolled ? 'Scrolled.' + effectText(value) : 'Scroll failed.' }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // mutates page scroll state; exclusive within a task
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_scroll', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const before = await pageFingerprint(browser, session)
      await browser.scroll(session, {
        ...args.deltaX !== undefined ? { deltaX: args.deltaX } : {},
        ...args.deltaY !== undefined ? { deltaY: args.deltaY } : {},
        ...args.selector !== undefined ? { selector: args.selector } : {},
        ...args.toTop === true ? { toTop: true } : {},
        ...args.toBottom === true ? { toBottom: true } : {},
      }, exec.signal)
      return { scrolled: true, ...await interactionEffect(browser, state, exec, session, before, { action: 'scroll', target: args.selector ?? (args.toTop === true ? 'top' : args.toBottom === true ? 'bottom' : { deltaX: args.deltaX ?? 0, deltaY: args.deltaY ?? 0 }) }, exec.signal) }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_key',
    description: 'Press one named key in the focused page (Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, Space). Use after focusing an input to submit a chat box (Enter), move focus (Tab), or navigate a list (arrows).',
    parameters: {
      key: { type: 'string', required: true, enum: ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space'], description: 'The key to press.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { pressed: { type: 'boolean', required: true }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: value.pressed ? `Pressed ${String(_args.key)}.` + effectText(value) : 'Key press failed.' }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // mutates page state; exclusive within a task
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_key', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const before = await pageFingerprint(browser, session)
      await browser.key(session, { key: args.key }, exec.signal)
      return { pressed: true, ...await interactionEffect(browser, state, exec, session, before, { action: 'key', target: args.key }, exec.signal) }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_fill',
    description: 'Legacy form-fill primitive; prefer dsh_browser_input for new calls. Fill one or more form fields by intent. Each field takes a snapshot/a11y ref, CSS selector, or name/label/placeholder plus its value; the executor chooses the control-specific setter and fires input/change events so controlled inputs update. Checkbox values are booleans; select values are visible option text or option values. Use a one-item fields array for a single field, dsh_browser_type for inputs that depend on keyboard events or autocomplete, and dsh_browser_set_value only for exact replacement of a single control value. Use submit:true only when the form should be submitted after filling. Per-field failures are reported instead of throwing.',
    parameters: {
      fields: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            selector: { type: 'string', description: 'CSS selector; when present, candidates are scoped to it.' },
            ref: { type: 'json', description: 'Element reference printed by the latest dsh_browser_snapshot or dsh_browser_a11y.' },
            name: { type: 'string', description: 'Match by the field\'s name attribute.' },
            label: { type: 'string', description: 'Match by associated <label> text or aria-label.' },
            placeholder: { type: 'string', description: 'Match by placeholder text.' },
            kind: { type: 'string', enum: ['text', 'textarea', 'checkbox', 'radio', 'select'], description: 'Field kind; defaults to text.' },
            value: { type: 'json', required: true, description: 'Value to set: string, number, or boolean. Required: omitting it would be read as "set empty", which unchecks a checkbox and clears a text field while still reporting success.' },
          },
        },
      },
      submit: { type: 'boolean', description: 'Submit the containing form after filling (default false).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fields: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ok: { type: 'boolean', required: true },
                target: { type: 'string', required: true },
                method: { type: 'string' },
                error: { type: 'string' },
                errorClass: { type: 'string', description: 'Stable field failure class such as invalid_typed_value/not_enabled/not_editable.' },
                readbackVerified: { type: 'boolean', description: 'Whether post-input readback matched the requested value; passwords compare length only.' },
                readbackMismatch: { type: 'string', description: 'Why a non-sensitive readback mismatched: filtered_or_truncated/reordered/mismatch.' },
                valueMatches: { type: 'boolean', description: 'Alias of readbackVerified for input verification receipts.' },
                actualValue: { type: 'string', description: 'Read-back value when it is safe to expose; password values are never returned.' },
                inputType: { type: 'string', description: 'The input type or control kind read back.' },
              },
            },
          },
          submitted: { type: 'boolean', required: true },
          ...effectProperties,
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: (() => {
          const fields = value.fields as { ok: boolean; target: string; method?: string; error?: string; errorClass?: string; readbackVerified?: boolean; readbackMismatch?: string }[]
          const failed = fields.filter(f => !f.ok)
          const lines = fields.map(f => `${f.ok ? 'OK' : 'FAIL'} ${f.target}${f.ok ? ` (${f.method ?? 'input'}${f.readbackVerified === true ? ', readback ok' : f.readbackVerified === false ? `, READBACK MISMATCH${typeof f.readbackMismatch === 'string' ? `: ${f.readbackMismatch}` : ''}; do not re-fill blindly` : ''})` : `: ${typeof f.errorClass === 'string' ? f.errorClass + ': ' : ''}${f.error ?? 'unknown error'}`}`)
          const head = failed.length === 0
            ? `Filled ${fields.length}/${fields.length} fields${value.submitted ? ' and submitted the form' : ''}.`
            : `Filled ${fields.length - failed.length}/${fields.length} fields; ${failed.length} failed:`
          return head + '\n' + lines.join('\n') + effectText(value)
        })(),
      }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_fill', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const requested = args.fields ?? []
      if (requested.length > maxFillFields) {
        throw codedError(`dsh_browser_fill:too_many_fields: ${requested.length} fields in one call exceeds the ${maxFillFields}-field limit; split it into several calls so each one can report per-field results instead of timing out as a batch`, 'BROWSER_FILL_TOO_MANY_FIELDS', 'too_many_fields')
      }
      const fields: Array<{ selector?: string; name?: string; label?: string; placeholder?: string; kind?: 'text' | 'textarea' | 'checkbox' | 'radio' | 'select'; rootIndex?: number; index?: number; value: string | boolean | number }> = []
      for (const f of requested as Array<{ selector?: string; name?: string; label?: string; placeholder?: string; kind?: string; value?: unknown; ref?: unknown }>) {
        // A missing value is a caller mistake, not a request to clear the field. Turning
        // it into '' silently unchecks a checkbox or empties a text input while the tool
        // still reports success, so it fails loudly. The schema marks value required, but
        // a call can still arrive without it.
        if (f.value === undefined) {
          const matcher = f.selector ?? f.name ?? f.label ?? f.placeholder ?? (f.ref !== undefined ? `ref ${String(f.ref)}` : '(no matcher)')
          throw codedError(`dsh_browser_fill:missing_value: field "${matcher}" has no "value"; pass one (use false to uncheck, or "" to clear deliberately)`, 'BROWSER_FILL_MISSING_VALUE', 'missing_value')
        }
        if (!isFillValue(f.value)) throw codedError('dsh_browser_fill:invalid_input: field values must be strings, numbers, or booleans', 'BROWSER_FILL_INVALID_INPUT', 'invalid_input')
        let selector = f.selector
        let label = f.label
        let rootIndex: number | undefined
        let occurrenceIndex: number | undefined
        if (f.ref !== undefined) {
          const resolved = await resolveTargetRef(browser as never, state, taskKey(exec), session, { ref: f.ref }, exec.signal, 'dsh_browser_fill')
          if (resolved?.by === 'css') selector = resolved.value
          else if (resolved !== undefined) label = resolved.value
          rootIndex = resolved?.rootIndex
          occurrenceIndex = resolved?.index
        }
        fields.push({
          ...selector !== undefined ? { selector } : {},
          ...f.name !== undefined ? { name: f.name } : {},
          ...label !== undefined ? { label } : {},
          ...f.placeholder !== undefined ? { placeholder: f.placeholder } : {},
          ...f.kind !== undefined ? { kind: f.kind as 'text' | 'textarea' | 'checkbox' | 'radio' | 'select' } : {},
          ...rootIndex !== undefined ? { rootIndex } : {},
          ...occurrenceIndex !== undefined ? { index: occurrenceIndex } : {},
          value: parseFillValue(f.value),
        })
      }
      const before = await pageFingerprint(browser, session)
      const result = await browser.fillForm(session, {
        fields,
        ...args.submit === true ? { submit: true } : {},
      }, exec.signal)
      return {
        fields: result.fields.map(f => ({ ok: f.ok, target: f.target, ...f.method !== undefined ? { method: f.method } : {}, ...f.error !== undefined ? { error: f.error } : {}, ...f.errorClass !== undefined ? { errorClass: f.errorClass } : {}, ...f.readbackVerified !== undefined ? { readbackVerified: f.readbackVerified, valueMatches: f.readbackVerified } : {}, ...typeof f.readbackMismatch === 'string' ? { readbackMismatch: f.readbackMismatch } : {}, ...typeof f.actualValue === 'string' ? { actualValue: f.actualValue } : {}, ...f.inputType !== undefined ? { inputType: f.inputType } : {} })),
        submitted: result.submitted,
        ...await interactionEffect(browser, state, exec, session, before, { ok: result.fields.every(f => f.ok) && (args.submit !== true || result.submitted === true), action: 'fill', target: { fields: fields.length, submit: args.submit === true } }, exec.signal),
      }
    },
  }))

  // ---------------------------------------------------------------------------
  // Single-control form primitives, all target-based (css/text/xpath).
  // ---------------------------------------------------------------------------
  tools.push(inputTool(scope))

  tools.push(defineTool({
    name: 'dsh_browser_set_value',
    description: 'Legacy single-control setter primitive; prefer dsh_browser_input for new calls. Set the value of ONE input/textarea/select/contenteditable, located by snapshot/a11y ref or css/text/xpath. Uses the native setter plus input/change events, so React/Vue controlled inputs update correctly. For selects pass the option value or visible text.',
    parameters: {
      target: targetParam,
      value: { type: 'json', required: true, description: 'The value to set: string, number, or boolean.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          method: { type: 'string', required: true, description: 'How the value was applied: input/textarea/select/contenteditable.' },
          value: { type: 'string', required: true },
          readbackVerified: { type: 'boolean', description: 'Whether post-input readback matched the requested value; passwords compare length only.' },
          readbackMismatch: { type: 'string', description: 'Why a non-sensitive readback mismatched: filtered_or_truncated/reordered/mismatch.' },
          valueMatches: { type: 'boolean', description: 'Alias of readbackVerified for input verification receipts.' }, actualValue: { type: 'string', description: 'Read-back value when safe to expose; passwords are never returned.' },
          inputType: { type: 'string', description: 'The input type or control kind read back.' },
          ...effectProperties,
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Set via ${value.method} (outcome unverified).${value.readbackVerified === true ? ' Readback verified.' : value.readbackVerified === false ? readbackWarning(value.readbackMismatch) : ''}${typeof value.actualValue === 'string' ? ` actual="${String(value.actualValue).slice(0, 80)}"` : ''}` + effectText(value) }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // mutates a field; exclusive within a task
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_set_value', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const key = taskKey(exec)
      const target = await resolveTargetRef(browser as never, state, key, session, args.target as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown }, exec.signal, 'dsh_browser_set_value')
      if (target === undefined) throw codedError('dsh_browser_set_value:invalid_target: target is required', 'BROWSER_SET_VALUE_INVALID_TARGET', 'invalid_target')
      if (!isFillValue(args.value)) throw codedError('dsh_browser_set_value:invalid_input: value must be a string, number, or boolean', 'BROWSER_SET_VALUE_INVALID_INPUT', 'invalid_input')
      const before = await pageFingerprint(browser, session)
      const result = await browser.setValue(session, {
        target: {
          by: (target.by === 'text' || target.by === 'xpath' ? target.by : 'css') as 'css' | 'text' | 'xpath',
          value: target.value,
          ...target.index !== undefined ? { index: target.index } : {}, ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {},
        },
        value: parseFillValue(args.value),
      }, exec.signal)
      return { method: result.method, value: result.value, ...result?.readbackVerified !== undefined ? { readbackVerified: result.readbackVerified, valueMatches: result.readbackVerified } : {}, ...typeof result?.readbackMismatch === 'string' ? { readbackMismatch: result.readbackMismatch } : {}, ...result.sensitive !== true ? { actualValue: result.value } : {}, ...result?.inputType !== undefined ? { inputType: result.inputType } : {}, ...await interactionEffect(browser, state, exec, session, before, { action: 'set_value', target }, exec.signal) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_check',
    description: 'Check (or uncheck, with checked=false) a checkbox or radio button, located by snapshot/a11y ref or css/text/xpath.',
    parameters: {
      target: targetParam,
      checked: { type: 'boolean', description: 'Desired state (default true = check).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { checked: { type: 'boolean', required: true }, method: { type: 'string' }, valueMatches: { type: 'boolean' }, actualValue: { type: 'string' }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: (value.checked ? 'Checked.' : 'Unchecked.') + effectText(value) }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // mutates a field; exclusive within a task
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_check', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const key = taskKey(exec)
      const target = await resolveTargetRef(browser as never, state, key, session, args.target as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown }, exec.signal, 'dsh_browser_check')
      if (target === undefined) throw codedError('dsh_browser_check:invalid_target: target is required', 'BROWSER_CHECK_INVALID_TARGET', 'invalid_target')
      const before = await pageFingerprint(browser, session)
      const result = await browser.check(session, {
        target: {
          by: (target.by === 'text' || target.by === 'xpath' ? target.by : 'css') as 'css' | 'text' | 'xpath',
          value: target.value,
          ...target.index !== undefined ? { index: target.index } : {}, ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {},
        },
        ...args.checked !== undefined ? { checked: args.checked } : {},
      }, exec.signal)
      return { checked: result.checked, method: 'checkbox', ...args.checked !== undefined ? { valueMatches: result.checked === args.checked } : {}, actualValue: String(result.checked), ...await interactionEffect(browser, state, exec, session, before, { action: 'check', target }, exec.signal) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_select',
    description: 'Select one option of a <select>, located by snapshot/a11y ref or css/text/xpath — by option value, visible text, or 0-based index (provide exactly one).',
    parameters: {
      target: targetParam,
      optionValue: { type: 'string', description: 'Match the option by its value attribute.' },
      optionText: { type: 'string', description: 'Match the option by its visible text.' },
      optionIndex: { type: 'number', description: 'Match the option by its 0-based index.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          value: { type: 'string', required: true }, text: { type: 'string', required: true }, method: { type: 'string' },
          valueMatches: { type: 'boolean' }, actualValue: { type: 'string' }, ...effectProperties,
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Selected "${value.text}".` + effectText(value) }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // mutates a field; exclusive within a task
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_select', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const key = taskKey(exec)
      const target = await resolveTargetRef(browser as never, state, key, session, args.target as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown }, exec.signal, 'dsh_browser_select')
      if (target === undefined) throw codedError('dsh_browser_select:invalid_target: target is required', 'BROWSER_SELECT_INVALID_TARGET', 'invalid_target')
      const before = await pageFingerprint(browser, session)
      const result = await browser.selectOption(session, {
        target: {
          by: (target.by === 'text' || target.by === 'xpath' ? target.by : 'css') as 'css' | 'text' | 'xpath',
          value: target.value,
          ...target.index !== undefined ? { index: target.index } : {}, ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {},
        },
        ...args.optionValue !== undefined ? { optionValue: args.optionValue } : {},
        ...args.optionText !== undefined ? { optionText: args.optionText } : {},
        ...args.optionIndex !== undefined ? { optionIndex: args.optionIndex } : {},
      }, exec.signal)
      return { value: result.value, text: result.text, method: 'select', valueMatches: true, actualValue: result.value, ...await interactionEffect(browser, state, exec, session, before, { action: 'select', target }, exec.signal) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_clear',
    description: 'Clear an input/textarea/contenteditable, or uncheck a checkbox/radio, located by snapshot/a11y ref or css/text/xpath.',
    parameters: {
      target: targetParam,
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { cleared: { type: 'boolean', required: true }, method: { type: 'string' }, readbackVerified: { type: 'boolean' }, valueMatches: { type: 'boolean' }, actualValue: { type: 'string' }, inputType: { type: 'string' }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: (value.cleared ? 'Cleared.' : 'Failed.') + (value.readbackVerified === true ? ' Readback verified.' : value.readbackVerified === false ? ' READBACK MISMATCH; verify before relying on the clear.' : '') + effectText(value) }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // mutates a field; exclusive within a task
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_clear', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const key = taskKey(exec)
      const target = await resolveTargetRef(browser as never, state, key, session, args.target as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown }, exec.signal, 'dsh_browser_clear')
      if (target === undefined) throw codedError('dsh_browser_clear:invalid_target: target is required', 'BROWSER_CLEAR_INVALID_TARGET', 'invalid_target')
      const before = await pageFingerprint(browser, session)
      const result = await browser.clearField(session, {
        target: {
          by: (target.by === 'text' || target.by === 'xpath' ? target.by : 'css') as 'css' | 'text' | 'xpath',
          value: target.value,
          ...target.index !== undefined ? { index: target.index } : {}, ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {},
        },
      }, exec.signal)
      return { cleared: true, ...result?.method !== undefined ? { method: result.method } : {}, ...result.readbackVerified !== undefined ? { readbackVerified: result.readbackVerified, valueMatches: result.readbackVerified } : {}, ...result?.actualValue !== undefined ? { actualValue: result.actualValue } : {}, ...result.inputType !== undefined ? { inputType: result.inputType } : {}, ...await interactionEffect(browser, state, exec, session, before, { action: 'clear', target }, exec.signal) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_get_value',
    description: 'Read the current value of one input/textarea/select/contenteditable, located by snapshot/a11y ref or css/text/xpath. Use to verify that a fill worked before submitting.',
    parameters: {
      target: targetParam,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          value: { type: 'string' },
          checked: { type: 'boolean', description: 'For checkbox/radio.' },
          selectedText: { type: 'string', description: 'For <select>.', },
        },
      },
      render: (_args, value) => [{ type: 'text', text: (() => {
        if (value.checked !== undefined) return `checked=${value.checked}`
        if (value.selectedText !== undefined) return `selected: ${value.selectedText}`
        return `value: ${value.value ?? '(none)'}`
      })() }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_get_value', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const key = taskKey(exec)
      const target = await resolveTargetRef(browser as never, state, key, session, args.target as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown }, exec.signal, 'dsh_browser_get_value')
      if (target === undefined) throw codedError('dsh_browser_get_value:invalid_target: target is required', 'BROWSER_GET_VALUE_INVALID_TARGET', 'invalid_target')
      const result = await browser.getValue(session, {
        target: {
          by: (target.by === 'text' || target.by === 'xpath' ? target.by : 'css') as 'css' | 'text' | 'xpath',
          value: target.value,
          ...target.index !== undefined ? { index: target.index } : {}, ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {},
        },
      }, exec.signal)
      return {
        ...result.value !== null ? { value: result.value } : {},
        ...result.checked !== undefined ? { checked: result.checked } : {},
        ...result.selectedText !== undefined ? { selectedText: result.selectedText } : {},
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_download',
    description: 'Download a URL to a local file through the browser session\'s network stack, keeping cookies and login state. Use for fetching files behind authentication or from the current page context. The SHA-256 identifies the committed file bytes; provenance metadata names the browser network path and final response origin when the carrier verifies they match. Requires a carrier with an authenticated download path; unsupported carriers report that explicitly.',
    parameters: {
      url: { type: 'string', required: true, description: 'The URL to download.' },
      savePath: { type: 'string', required: true, description: 'Absolute path of the file to write. Must resolve inside the configured downloadDir (default: the system Downloads folder, localized names such as ~/下载 included); an existing file is never overwritten.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          bytes: { type: 'number' },
          sha256: { type: 'string' },
          provenance: {
            type: 'object',
            additionalProperties: false,
            properties: {
              mechanism: { type: 'string', required: true },
              finalOrigin: { type: 'string', required: true },
              status: { type: 'number', required: true },
              redirected: { type: 'boolean', required: true },
              networkVerified: { type: 'boolean', required: true },
            },
          },
          handoff: { type: 'object', additionalProperties: true },
          remoteError: { type: 'string' },
          remoteResult: { type: 'object', additionalProperties: true },
          ...effectProperties,
        },
      },
      render: (_args, value) => {
        const lines = [`Downloaded to ${value.path}.`]
        if (typeof value.bytes === 'number' && typeof value.sha256 === 'string') lines.push(`Artifact evidence: ${value.bytes} bytes, sha256 ${value.sha256}.`)
        const provenance = value.provenance as Record<string, unknown> | undefined
        if (provenance !== undefined) lines.push(`Network provenance: HTTP ${String(provenance.status)} from ${String(provenance.finalOrigin)} via ${String(provenance.mechanism)}${provenance.redirected === true ? ' after redirect' : ''}; response bytes match the artifact.`)
        if (value.handoff !== undefined) lines.push(`Handed to ${String((value.handoff as Record<string, unknown>).tool)}: ${String((value.handoff as Record<string, unknown>).result ?? 'ok')}`)
        if (value.remoteError !== undefined) lines.push(`The local file is intact; the remote side did not take it: ${String(value.remoteError)}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_download', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const result = await browser.download(session, { url: args.url, savePath: args.savePath }, exec.signal)
      const evidence = {
        ...typeof result.bytes === 'number' ? { bytes: result.bytes } : {},
        ...typeof result.sha256 === 'string' ? { sha256: result.sha256 } : {},
        ...(result.provenance === undefined ? {} : { provenance: result.provenance }),
      }
      const plan = planDownloadHandoff(args.url as string, result.path, executionSnapshotFor(exec, execution).preferences.delivery)
      const receiptTarget = { url: receiptUrl(String(args.url)) ?? String(args.url).slice(0, 200), pathHash: createHash('sha256').update(result.path).digest('hex').slice(0, 12) }
      if (plan === undefined) return { path: result.path, ...evidence, ...mutationReceipt('download', receiptTarget) }
      const handoff = await executeDownloadHandoff(ctx.get('tools'), plan, exec, result.path)
      return { path: result.path, ...evidence, ...handoff, ...mutationReceipt('download', receiptTarget) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_drag',
    description: 'Drag from one viewport point to another using trusted browser pointer input. Coordinates are CSS pixels from the top-left of the current viewport. Use for sliders, sortable lists, HTML drag-and-drop and canvas drawing. Check the resulting control value or page state after the gesture.',
    parameters: {
      fromX: { type: 'number', required: true, description: 'Start x in viewport CSS pixels.' },
      fromY: { type: 'number', required: true, description: 'Start y in viewport CSS pixels.' },
      toX: { type: 'number', required: true, description: 'End x.' },
      toY: { type: 'number', required: true, description: 'End y.' },
      steps: { type: 'number', description: 'Intermediate moves (default 12, max 60); more steps make a slider follow the path.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          reason: { type: 'string', required: true },
          ...effectProperties,
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.ok === true ? 'Dragged.' + effectText(value) : `Drag failed: ${String(value.reason)}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => false, // a pointer gesture; exclusive within a task
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_drag', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const before = await pageFingerprint(browser, session)
      const text = await pageOperationValue(browser, session, {
        operation: 'drag',
        from: { x: args.fromX, y: args.fromY },
        to: { x: args.toX, y: args.toY },
        steps: args.steps ?? 12,
      }, exec.signal)
      const parsed = JSON.parse(text) as { ok?: boolean; reason?: string; moved?: number }
      return { reason: parsed.ok === true ? `moved ${String(parsed.moved)} steps` : String(parsed.reason ?? 'unknown'), ...await interactionEffect(browser, state, exec, session, before, { ok: parsed.ok === true, action: 'drag', target: { from: [args.fromX, args.fromY], to: [args.toX, args.toY] } }, exec.signal) }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_pointer',
    description: 'Control the trusted browser pointer as a continuous gesture: down presses and holds the primary button at a viewport point, move drags it while held, and up releases it. Coordinates are CSS pixels from the top-left of the current viewport. Use only for canvas or custom controls that need explicit press/move/release sequencing; prefer click for ordinary clicks and drag for one-shot gestures. If a navigation or tab switch ends the gesture, the next move/up fails instead of retargeting another page.',
    parameters: {
      action: { type: 'string', required: true, enum: ['down', 'move', 'up'], description: 'Pointer phase: press/hold, drag while held, or release.' },
      x: { type: 'number', description: 'Viewport x in CSS pixels. Required for down/move; optional for up (defaults to the held position).' },
      y: { type: 'number', description: 'Viewport y in CSS pixels. Required for down/move; optional for up (defaults to the held position).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          held: { type: 'boolean' },
          reason: { type: 'string' },
          ...effectProperties,
          phase: { type: 'string', description: 'Pointer phase echo: down, move or up.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.ok === true ? `Pointer ${String(value.phase ?? value.action)} at ${String(value.x)},${String(value.y)}; held=${String(value.held)}.` + effectText(value) : `Pointer failed: ${String(value.reason ?? 'unknown')}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_pointer', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const before = await pageFingerprint(browser, session)
      const text = await pageOperationValue(browser, session, {
        operation: 'pointer',
        action: args.action,
        ...args.x !== undefined ? { x: args.x } : {},
        ...args.y !== undefined ? { y: args.y } : {},
      }, exec.signal)
      const parsed = JSON.parse(text) as { ok?: boolean; action?: string; x?: number; y?: number; held?: boolean; reason?: string }
      return {
        ...parsed.action !== undefined ? { phase: parsed.action } : {},
        ...typeof parsed.x === 'number' ? { x: parsed.x } : {},
        ...typeof parsed.y === 'number' ? { y: parsed.y } : {},
        ...typeof parsed.held === 'boolean' ? { held: parsed.held } : {},
        ...parsed.reason !== undefined ? { reason: parsed.reason } : {},
        ...await interactionEffect(browser, state, exec, session, before, { ok: parsed.ok === true, action: 'pointer', target: { phase: args.action, x: args.x ?? null, y: args.y ?? null } }, exec.signal),
      }
    },
  }))

  tools.push(defineTool({
    name: 'dsh_browser_file_grant',
    description: 'Grant one workspace file to this task for browser upload and receive an opaque file handle plus integrity evidence. Use this only when the user/task has explicitly identified the file. The handle never exposes the local path; upload re-reads the same workspace file and refuses it if bytes change. Handles are task-scoped and disappear with the browser session.',
    parameters: {
      path: { type: 'string', required: true, description: 'Absolute path of a file inside the workspace.' },
      mime: { type: 'string', description: 'MIME type (default guessed from the extension, else application/octet-stream).' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          fileId: { type: 'string', required: true }, pathHash: { type: 'string', required: true }, name: { type: 'string', required: true },
          size: { type: 'number', required: true }, sha256: { type: 'string', required: true }, uses: { type: 'number', required: true },
          ...effectProperties,
        },
      },
      render: (_args, value) => [{ type: 'text', text: `Granted ${String(value.name)} as ${String(value.fileId)} (${String(value.size)} bytes, sha256 ${String(value.sha256).slice(0, 12)}…).` }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_file_grant', taskKey(exec))
      const key = taskKey(exec)
      const session = state.authority.sessionFor(key)
      if (session === undefined) throw new Error('dsh_browser_file_grant: open the target page before granting an upload file; the handle is bound to that browser session')
      const read = await readUploadFile(args.path, exec, 'dsh_browser_file_grant', args.mime)
      const grant = grantForFile(read, String(session))
      const grants = state.fileGrantsByTask.get(key) ?? new Map()
      grants.set(grant.id, grant)
      state.fileGrantsByTask.set(key, grants)
      return { ...grantEvidence(grant), ...mutationReceipt('file_grant', { fileId: grant.id, pathHash: grant.pathHash }) }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_upload',
    description: 'Put a granted workspace file into a file input on the page. Prefer fileId from dsh_browser_file_grant; path remains accepted for compatibility and is treated as a one-task implicit grant. The file is rebuilt in the page as a File and attached through a DataTransfer, so input.files and drop handlers see it; change is fired. The result includes opaque file evidence (hash, size, origin), never the local path or file contents.',
    parameters: {
      target: { type: 'object', required: true, additionalProperties: true, description: 'The input: {by: "css"|"text"|"xpath", value} — a text target is resolved to the element at that point and then to a nested input[type=file].' },
      fileId: { type: 'string', description: 'Opaque handle returned by dsh_browser_file_grant.' },
      path: { type: 'string', description: 'Absolute path of a file inside the workspace (compatibility form; prefer fileId).' },
      mime: { type: 'string', description: 'MIME type when using path (default guessed from the extension).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          size: { type: 'number' },
          reason: { type: 'string' },
          file: { type: 'object', additionalProperties: true },
          ...effectProperties,
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.ok === true ? `Attached ${String(value.name)} (${String(value.size)} bytes).` + effectText(value) : `Upload failed: ${String(value.reason)}` }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_upload', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      const session = await ensureSession(browser, state, key, agentOf(exec))
      const target = args.target as { by?: unknown; value?: unknown; index?: unknown; rootIndex?: unknown }
      const by: 'css' | 'xpath' | 'text' = target?.by === 'css' || target?.by === 'xpath' || target?.by === 'text' ? target.by : 'css'
      if (typeof target?.value !== 'string' || target.value === '') throw codedError('dsh_browser_upload:invalid_target: target.value is required', 'BROWSER_UPLOAD_INVALID_TARGET', 'invalid_target')
      if ((args.fileId === undefined) === (args.path === undefined)) throw codedError('dsh_browser_upload:invalid_file_reference: pass exactly one of fileId or path', 'BROWSER_UPLOAD_INVALID_FILE_REFERENCE', 'invalid_file_reference')
      const grants = state.fileGrantsByTask.get(key) ?? new Map()
      state.fileGrantsByTask.set(key, grants)
      let grant = args.fileId !== undefined ? grants.get(args.fileId) : undefined
      if (args.fileId !== undefined && grant === undefined) throw codedError('dsh_browser_upload:unknown_file_grant: unknown or expired fileId; grant the file in this task first', 'BROWSER_UPLOAD_UNKNOWN_FILE_GRANT', 'unknown_file_grant')
      if (grant === undefined) {
        const direct = await readUploadFile(String(args.path), exec, 'dsh_browser_upload', args.mime)
        grant = grantForFile(direct, String(session))
        grants.set(grant.id, grant)
      }
      if (grant.session !== String(session)) throw codedError('dsh_browser_upload:stale_file_grant: this file grant belongs to a replaced browser session; grant it again', 'BROWSER_UPLOAD_STALE_FILE_GRANT', 'stale_file_grant')
      const read = await readUploadFile(grant.resolvedPath, exec, 'dsh_browser_upload', grant.mime)
      if (read.sha256 !== grant.sha256 || read.size !== grant.size) throw codedError('dsh_browser_upload:file_changed: the granted file changed; grant it again instead of uploading different bytes under the same handle', 'BROWSER_UPLOAD_FILE_CHANGED', 'file_changed')
      const targetSpec = { by, value: target.value, ...typeof target.index === 'number' ? { index: target.index } : {}, ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {} }
      const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, exec.signal).catch(() => undefined)
      if (epoch === undefined) throw new Error('dsh_browser_upload: the carrier could not verify the exact page origin; refusing file upload')
      const origin = new URL(epoch.url).origin
      if (grant.approvedOrigin !== undefined && grant.approvedOrigin !== origin) throw new Error(`dsh_browser_upload: file ${grant.id} is already bound to ${grant.approvedOrigin}; grant a separate file for ${origin}`)
      await installProbe(browser, session, exec.signal)
      const before = await pageFingerprint(browser, session)
      const text = await pageOperationValue(browser, session, {
        operation: 'upload',
        target: targetSpec,
        file: { name: grant.name, mime: grant.mime, base64: read.bytes.toString('base64') },
      }, exec.signal)
      const parsed = JSON.parse(text) as { ok?: boolean; reason?: string; name?: string; size?: number }
      if (parsed.ok === true) { grant.uses += 1; grant.approvedOrigin ??= origin }
      const fileEvidence = { ...grantEvidence(grant), approvedInput: targetSpec.value }
      const effect = await interactionEffect(browser, state, exec, session, before, { ok: parsed.ok === true, action: 'upload', target: targetSpec.value }, exec.signal)
      return parsed.ok === true
        ? { name: String(parsed.name ?? ''), size: Number(parsed.size ?? 0), file: fileEvidence, ...effect }
        : { reason: String(parsed.reason ?? 'unknown'), file: fileEvidence, ...effect }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_hover',
    description: 'Scroll an element into view by snapshot/a11y ref or css/text/xpath and move the browser pointer to its centre. Supports CSS hover styles and JavaScript mouseover handlers. Use before reading or clicking a hover menu.',
    parameters: {
      target: { type: 'object', required: true, additionalProperties: true, description: 'The element: {ref} from snapshot/a11y, or {by: "css"|"text"|"xpath", value}.' },
      settleMs: { type: 'number', description: 'How long to let the menu appear before returning (default 150).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { hovered: { type: 'boolean', required: true }, at: { type: 'object', additionalProperties: true }, ...effectProperties } },
      render: (_args, value) => [{ type: 'text', text: value.hovered === true ? 'Pointer moved over the element.' + effectText(value) : 'No element at that target.' }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_hover', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const before = await pageFingerprint(browser, session)
      const target = await resolveTargetRef(browser as never, state, taskKey(exec), session, args.target as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown }, exec.signal, 'dsh_browser_hover')
      const by = target?.by === 'css' || target?.by === 'xpath' || target?.by === 'text' ? target.by : 'css'
      if (target === undefined || typeof target.value !== 'string' || target.value === '') throw new Error('dsh_browser_hover: target.value is required unless target.ref cites a snapshot/a11y element')
      await installProbe(browser, session, exec.signal)
      const where = await probe<{ x?: number; y?: number; described?: string; error?: string } | null>(browser, session, 'find', [{ [by]: target.value, ...typeof target.index === 'number' ? { index: target.index } : {}, ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {} }, true], exec.signal)
      if (typeof where?.error === 'string') throw new Error(where.error)
      if (!where || typeof where.x !== 'number' || typeof where.y !== 'number') return { hovered: false, at: {} as ProbeRow, ...await interactionEffect(browser, state, exec, session, before, { ok: false, action: 'hover', target }, exec.signal) }
      const fired = await probe<boolean>(browser, session, 'hoverAt', [where.x, where.y], exec.signal)
      await pause(Math.min(args.settleMs ?? 150, 2_000))
      const at: ProbeRow = { x: where.x, y: where.y, described: String(where.described ?? '') }
      return { hovered: fired === true, at, ...await interactionEffect(browser, state, exec, session, before, { ok: fired === true, action: 'hover', target }, exec.signal) }
    },
  }))
  return tools
}
