/**
 * The single intent-level input tool.
 * @module dsh-browser/tool-browser/tools-input
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { assertAllowed, agentOf, taskKey, ensureSession, type ToolScope, type ToolDefinition } from './state.ts'
import { effectProperties, pageFingerprint, effectText } from './probe-client.ts'
import { resolveTargetRef } from './refs.ts'
import { interactionEffect } from './interaction-effect.ts'
import { selectAutocompleteSuggestion } from './autocomplete.ts'
import { codedError } from './errors.ts'
import { isFillValue, parseFillValue } from './form-values.ts'
import { targetIndex, targetParam, readbackWarning } from './target-param.ts'

/** Define dsh_browser_input for one apply. */
export function inputTool(scope: ToolScope): ToolDefinition {
  const { ctx, state, timeoutMs, maxFillFields } = scope
  return defineTool({
    name: 'dsh_browser_input',
    description: 'Enter or replace input values by intent, for one field or a whole form. The executor chooses the control-specific setter; use mode only to declare intent: replace (default with a target), insert at the caret/focus (default without one), or key-events for autocomplete and key handlers. Pass either fields for a form or target+value for one field. target accepts a snapshot/a11y ref or css/text/xpath. Checkbox values are booleans; select values are visible option text or option values. Use submit:true only when the form should be submitted; selectSuggestion chooses one visible autocomplete option after insertion. Returns readback verification when available.',
    parameters: {
      fields: {
        type: 'array',
        description: 'Form fields to fill in one call. Use instead of target+value; every item needs a matcher (ref/selector/name/label/placeholder) and value.',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            selector: { type: 'string' }, ref: { type: 'json' }, name: { type: 'string' }, label: { type: 'string' }, placeholder: { type: 'string' },
            kind: { type: 'string', enum: ['text', 'textarea', 'checkbox', 'radio', 'select'] },
            value: { type: 'json', required: true, description: 'String, number, or boolean value.' },
          },
        },
      },
      target: { type: 'object', additionalProperties: false, properties: targetParam.properties, description: 'The field to input; locate it by snapshot/a11y ref or css/text/xpath. Omit only for insert/key-events into the focused editable element.' },
      value: { type: 'json', description: 'The value to enter for one target: string, number, or boolean.' },
      mode: { type: 'string', enum: ['replace', 'insert', 'key-events'], description: 'Input intent: replace the target value (default with a target), insert at the caret/focus (default without one), or use key-events for autocomplete/key handlers.' },
      submit: { type: 'boolean', description: 'Submit the containing form after replacing fields (default false).' },
      selectSuggestion: { type: 'string', description: 'Visible autocomplete suggestion text to select after insert/key-events input; absence or ambiguity fails closed after the insertion.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', required: true },
          method: { type: 'string' },
          value: { type: 'string' },
          fields: { type: 'array', items: { type: 'object', additionalProperties: true } },
          submitted: { type: 'boolean' },
          readbackVerified: { type: 'boolean' },
          readbackMismatch: { type: 'string' },
          valueMatches: { type: 'boolean' },
          actualValue: { type: 'string' },
          inputType: { type: 'string' },
          suggestionSelected: { type: 'string' },
          ...effectProperties,
        },
      },
      render: (_args, value) => [{ type: 'text', text: (() => {
        const rows = Array.isArray(value.fields) ? value.fields as Array<{ ok?: boolean; target?: string; method?: string; errorClass?: string; error?: string; readbackVerified?: boolean; readbackMismatch?: string }> : []
        if (rows.length > 0) {
          const failed = rows.filter(row => row.ok !== true)
          const head = failed.length === 0 ? `Input dispatched to ${rows.length}/${rows.length} fields${value.submitted === true ? ' and the form was submitted' : ''}.` : `Input dispatched to ${rows.length - failed.length}/${rows.length} fields; ${failed.length} failed.`
          return head + '\n' + rows.map(row => `${row.ok === true ? 'OK' : 'FAIL'} ${String(row.target ?? 'field')}${row.ok === true ? ` (${String(row.method ?? 'input')}${row.readbackVerified === true ? ', readback ok' : row.readbackVerified === false ? `, READBACK MISMATCH${typeof row.readbackMismatch === 'string' ? `: ${row.readbackMismatch}` : ''}; do not re-fill blindly` : ''})` : `: ${typeof row.errorClass === 'string' ? row.errorClass + ': ' : ''}${String(row.error ?? 'unknown error')}`}`).join('\n') + effectText(value)
        }
        const readback = value.readbackVerified === true ? ' Readback verified.' : value.readbackVerified === false ? readbackWarning(value.readbackMismatch) : ''
        const suggestion = typeof value.suggestionSelected === 'string' ? ` Selected suggestion "${String(value.suggestionSelected)}".` : ''
        return `Input dispatched (${String(value.mode)}${typeof value.method === 'string' ? ` via ${String(value.method)}` : ''}, outcome unverified).${suggestion}${readback}` + effectText(value)
      })() }],
    },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const mode = args.mode === 'replace' || args.mode === 'insert' || args.mode === 'key-events' ? args.mode : (args.selectSuggestion !== undefined || (args.target === undefined && !Array.isArray(args.fields))) ? 'insert' : 'replace'
      const compatibilityName = Array.isArray(args.fields) || args.submit === true ? 'dsh_browser_fill' : mode === 'replace' ? 'dsh_browser_set_value' : 'dsh_browser_type'
      assertAllowed(state, 'dsh_browser_input', taskKey(exec), compatibilityName)
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const key = taskKey(exec)
      const session = await ensureSession(browser, state, key, agentOf(exec))
      const before = await pageFingerprint(browser, session)
      if (Array.isArray(args.fields)) {
        if (args.target !== undefined || args.value !== undefined) throw codedError('dsh_browser_input:invalid_target: pass either fields or target+value, not both', 'BROWSER_INPUT_INVALID_TARGET', 'invalid_target')
        if (args.mode !== undefined && args.mode !== 'replace') throw codedError('dsh_browser_input:invalid_input: fields are always replaced; use target+value with mode insert/key-events for keyboard input', 'BROWSER_INPUT_INVALID_INPUT', 'invalid_input')
        if (args.selectSuggestion !== undefined) throw codedError('dsh_browser_input:invalid_input: selectSuggestion applies to one target with mode insert/key-events, not a fields batch', 'BROWSER_INPUT_INVALID_INPUT', 'invalid_input')
        const requested = args.fields as Array<{ selector?: string; name?: string; label?: string; placeholder?: string; kind?: string; value?: unknown; ref?: unknown }>
        if (requested.length === 0) throw codedError('dsh_browser_input:missing_fields: fields must contain at least one field; use target+value for one field', 'BROWSER_INPUT_MISSING_FIELDS', 'missing_fields')
        if (requested.length > maxFillFields) throw codedError(`dsh_browser_input:too_many_fields: ${requested.length} fields in one call exceeds the ${maxFillFields}-field limit; split it into several calls`, 'BROWSER_INPUT_TOO_MANY_FIELDS', 'too_many_fields')
        const fields: Array<{ selector?: string; name?: string; label?: string; placeholder?: string; kind?: 'text' | 'textarea' | 'checkbox' | 'radio' | 'select'; rootIndex?: number; index?: number; value: string | boolean | number }> = []
        for (const f of requested) {
          if (f.value === undefined) throw codedError('dsh_browser_input:missing_value: every fields item needs a value; pass "" to clear deliberately', 'BROWSER_INPUT_MISSING_VALUE', 'missing_value')
          if (!isFillValue(f.value)) throw codedError('dsh_browser_input:invalid_input: field values must be strings, numbers, or booleans', 'BROWSER_INPUT_INVALID_INPUT', 'invalid_input')
          let selector = f.selector
          let label = f.label
          let rootIndex: number | undefined
          let occurrenceIndex: number | undefined
          if (f.ref !== undefined) {
            const resolved = await resolveTargetRef(browser as never, state, key, session, { ref: f.ref }, exec.signal, 'dsh_browser_input')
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
        const result = await browser.fillForm(session, { fields, ...args.submit === true ? { submit: true } : {} }, exec.signal)
        const rows = result.fields.map(f => ({ ok: f.ok, target: f.target, ...f.method !== undefined ? { method: f.method } : {}, ...f.error !== undefined ? { error: f.error } : {}, ...f.errorClass !== undefined ? { errorClass: f.errorClass } : {}, ...f.readbackVerified !== undefined ? { readbackVerified: f.readbackVerified, valueMatches: f.readbackVerified } : {}, ...typeof f.readbackMismatch === 'string' ? { readbackMismatch: f.readbackMismatch } : {}, ...typeof f.actualValue === 'string' ? { actualValue: f.actualValue } : {}, ...f.inputType !== undefined ? { inputType: f.inputType } : {} }))
        return {
          mode: 'replace', method: 'control-specific', fields: rows, submitted: result.submitted,
          ...await interactionEffect(browser, state, exec, session, before, { ok: rows.every(row => row.ok === true) && (args.submit !== true || result.submitted === true), action: 'input', target: { fields: fields.length, submit: args.submit === true } }, exec.signal),
        }
      }
      if (args.value === undefined) throw codedError('dsh_browser_input:missing_value: pass value for one target, or fields for a form', 'BROWSER_INPUT_MISSING_VALUE', 'missing_value')
      if (!isFillValue(args.value)) throw codedError('dsh_browser_input:invalid_input: value must be a string, number, or boolean', 'BROWSER_INPUT_INVALID_INPUT', 'invalid_input')
      const target = await resolveTargetRef(browser as never, state, key, session, args.target as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown } | undefined, exec.signal, 'dsh_browser_input')
      if (target !== undefined && typeof target.value === 'string' && target.value === '') throw codedError('dsh_browser_input:invalid_target: target.value is empty; pass a css selector, visible text or XPath, or omit target only for insert/key-events into the focused editable element', 'BROWSER_INPUT_INVALID_TARGET', 'invalid_target')
      const index = targetIndex(target)
      const resolvedTarget = target === undefined ? undefined : {
        by: (target.by === 'text' || target.by === 'xpath' ? target.by : 'css') as 'css' | 'text' | 'xpath',
        value: target.value,
        ...index !== undefined ? { index } : {},
        ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {},
      }
      if (mode === 'replace') {
        if (args.selectSuggestion !== undefined) throw codedError('dsh_browser_input:invalid_input: selectSuggestion needs mode insert or key-events so the suggestion list is keyboard-driven', 'BROWSER_INPUT_INVALID_INPUT', 'invalid_input')
        if (resolvedTarget === undefined || typeof resolvedTarget.value !== 'string' || resolvedTarget.value === '') throw codedError('dsh_browser_input:missing_target: replace needs a target; use insert or key-events to enter into the focused editable element', 'BROWSER_INPUT_MISSING_TARGET', 'missing_target')
        const result = await browser.setValue(session, { target: resolvedTarget, value: parseFillValue(args.value), ...args.submit === true ? { submit: true } : {} }, exec.signal)
        return {
          mode, method: result.method, value: result.value,
          ...result.submitted !== undefined ? { submitted: result.submitted } : {},
          ...result?.readbackVerified !== undefined ? { readbackVerified: result.readbackVerified, valueMatches: result.readbackVerified } : {},
          ...typeof result?.readbackMismatch === 'string' ? { readbackMismatch: result.readbackMismatch } : {},
          ...result.sensitive !== true ? { actualValue: result.value } : {},
          ...result?.inputType !== undefined ? { inputType: result.inputType } : {},
          ...await interactionEffect(browser, state, exec, session, before, { ok: args.submit !== true || result.submitted === true, action: 'input', target }, exec.signal),
        }
      }
      if (args.submit === true) throw codedError('dsh_browser_input:invalid_input: submit applies to replace input or a fields batch, not insert/key-events', 'BROWSER_INPUT_INVALID_INPUT', 'invalid_input')
      const typed = await browser.type(session, { text: String(args.value), keyEvents: mode === 'key-events', ...resolvedTarget !== undefined ? { target: resolvedTarget } : {} }, exec.signal)
      const suggestion = typeof args.selectSuggestion === 'string' && args.selectSuggestion !== '' ? await selectAutocompleteSuggestion(browser as never, session as never, args.selectSuggestion, exec.signal) : undefined
      return {
        mode, method: mode === 'key-events' ? 'key-events' : 'insert',
        ...typed?.readbackVerified !== undefined ? { readbackVerified: typed.readbackVerified, valueMatches: typed.readbackVerified } : {},
        ...typeof typed?.readbackMismatch === 'string' ? { readbackMismatch: typed.readbackMismatch } : {},
        ...typeof typed?.actualValue === 'string' ? { actualValue: typed.actualValue } : {},
        ...suggestion !== undefined ? { suggestionSelected: suggestion.label } : {},
        ...await interactionEffect(browser, state, exec, session, before, { action: 'input', target: target ?? 'focused editable element' }, exec.signal),
      }
    },
  })
}
