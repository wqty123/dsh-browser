import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'

import { apply } from '../lib/tool-browser/index.js'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { hiddenPasswordMarker, isLikelyPasswordTarget, isPasswordInput } from '../lib/tool-browser/password-redaction.js'

const SECRET = 'S3cr3t!Pass#2026'

function makeHost({ focused, evaluate, insertTextError } = {}) {
  const events = { evaluates: [], insertText: '' }
  const handle = {
    id: 'view-1',
    loadURL: async () => {},
    getURL: () => 'https://login.example.test/',
    getTitle: () => 'Sign in',
    canGoBack: () => false,
    canGoForward: () => false,
    goBack: () => {},
    goForward: () => {},
    reload: () => {},
    destroy: () => {},
    sendCommand: async (method, params) => {
      if (method === 'Runtime.evaluate') {
        const expr = params?.expression ?? ''
        events.evaluates.push(expr)
        if (expr.includes('NON_TEXT_INPUTS') && focused) {
          return { result: { value: focused() } }
        }
        if (evaluate) return evaluate(method, params)
        return { result: { value: { ok: true } } }
      }
      if (method === 'Input.insertText') {
        if (insertTextError) throw insertTextError
        events.insertText += String(params?.text ?? '')
        return {}
      }
      return {}
    },
  }
  return {
    events,
    createView: () => handle,
    presentView: async () => handle,
    showView: async () => {},
    focusView: async () => {},
    destroyView: () => {},
    closeView: () => {},
  }
}

function mountTools(browserOverrides = {}, config = { surface: 'tools' }) {
  const tools = new Map()
  const disposers = []
  after(() => { for (const dispose of disposers) dispose?.() })
  const browser = {
    open: async () => 'session-pwd',
    exists: () => true,
    close: async () => {},
    openUrl: async () => {},
    snapshot: async () => ({
      url: 'https://login.example.test/',
      title: 'Sign in',
      elements: [],
      text: '',
    }),
    click: async () => {},
    key: async () => {},
    type: async () => undefined,
    setValue: async (_session, req) => ({ method: 'input', value: String(req.value) }),
    fillForm: async (_session, req) => ({
      fields: req.fields.map(f => ({ ok: true, target: f.selector ?? f.name ?? f.label ?? f.placeholder ?? 'field', method: 'input' })),
      submitted: req.submit === true,
    }),
    execute: async () => ({ ok: true, value: 'fp-1' }),
    pageOperation: async (_session, req) => {
      if (req.operation === 'install') return { ok: true, value: 'true' }
      if (req.operation === 'probe' && req.method === 'find') return { ok: true, value: 'null' }
      return { ok: true, value: 'null' }
    },
    ...browserOverrides,
  }
  apply({
    tools: { register: tool => tools.set(tool.name, tool) },
    systemPrompt: { section() {} },
    effect: fn => { disposers.push(fn()) },
    get: name => name === 'browser' ? browser : undefined,
  }, config)
  const exec = { agent: { id: 'pwd-owner' } }
  return { tools, exec }
}

test('password target heuristic matches explicit password targets without over-redacting ordinary inputs', () => {
  for (const target of [
    { by: 'css', value: 'input[type="password"]' },
    { by: 'css', value: '#user_password' },
    { by: 'css', value: '#newPassword' },
    { selector: 'input[name="pwd"]' },
    { label: '密码' },
    { placeholder: 'Enter passcode' },
  ]) {
    assert.equal(isLikelyPasswordTarget(target), true, JSON.stringify(target))
  }
  for (const target of [
    { by: 'css', value: '#username' },
    { by: 'css', value: '#email' },
    { by: 'css', value: '#passport' },
    { by: 'css', value: '#compass' },
    { by: 'css', value: '#search' },
    undefined,
  ]) {
    assert.equal(isLikelyPasswordTarget(target), false, JSON.stringify(target))
  }
  assert.equal(isPasswordInput({ sensitive: true }, { by: 'css', value: '#f2' }), true)
  assert.equal(isPasswordInput({ sensitive: false }, { by: 'css', value: '#password_hint' }), false)
  assert.equal(isPasswordInput(undefined, { by: 'css', value: '#password' }), true)
  assert.equal(isPasswordInput(undefined, undefined), false)
})

test('provider type detects focused password inputs (including shadow DOM/iframes) and scrubs insertText errors', async () => {
  const host = makeHost({
    focused: () => ({ editable: true, active: 'INPUT', sensitive: true }),
  })
  const provider = new ElectronBrowserProvider(host)
  const sid = await provider.open()
  const res = await provider.type(sid, { text: SECRET })
  assert.deepEqual(res, { sensitive: true })
  assert.equal(host.events.insertText, SECRET)

  const script = host.events.evaluates.find(expr => expr.includes('NON_TEXT_INPUTS'))
  const classify = activeElement => ({ ...vm.runInNewContext(script, { document: { activeElement, designMode: 'off' } }) })
  assert.deepEqual(classify({ tagName: 'INPUT', type: 'password' }), { editable: true, active: 'INPUT', sensitive: true })
  assert.deepEqual(classify({ tagName: 'INPUT', type: 'text' }), { editable: true, active: 'INPUT' })
  assert.deepEqual(
    classify({ tagName: 'X-AUTH', shadowRoot: { activeElement: { tagName: 'INPUT', type: 'password' } } }),
    { editable: true, active: 'INPUT', sensitive: true },
  )
  await provider.close(sid)

  const failingHost = makeHost({
    focused: () => ({ editable: true, active: 'INPUT', sensitive: true }),
    insertTextError: new Error(`CDP rejected ${SECRET}`),
  })
  const failingProvider = new ElectronBrowserProvider(failingHost)
  const sid2 = await failingProvider.open()
  await assert.rejects(
    failingProvider.type(sid2, { text: SECRET }),
    err => !err.message.includes(SECRET) && err.message.includes(hiddenPasswordMarker(SECRET)),
  )
  await failingProvider.close(sid2)

  // Cross-origin iframe focus cannot be inspected, so sensitive must be omitted (unknown), not false
  const iframeHost = makeHost({
    focused: () => ({ editable: true, active: 'IFRAME' }),
  })
  const iframeProvider = new ElectronBrowserProvider(iframeHost)
  const sid3 = await iframeProvider.open()
  const iframeRes = await iframeProvider.type(sid3, { text: SECRET })
  assert.deepEqual(iframeRes, {})
  await iframeProvider.close(sid3)
})

test('provider setValue redacts password input values and history while preserving ordinary inputs', async () => {
  const host = makeHost({
    evaluate: (_method, params) => {
      const expr = params.expression || ''
      if (expr.includes('setNative') && expr.includes('#pwd')) {
        return { result: { value: { ok: true, method: 'input', value: hiddenPasswordMarker(SECRET), sensitive: true } } }
      }
      if (expr.includes('setNative') && expr.includes('#user')) {
        return { result: { value: { ok: true, method: 'input', value: 'alice', sensitive: false } } }
      }
      return { result: { value: { ok: true } } }
    },
  })
  const provider = new ElectronBrowserProvider(host)
  const sid = await provider.open()
  const pwd = await provider.setValue(sid, { target: { by: 'css', value: '#pwd' }, value: SECRET })
  assert.equal(pwd.sensitive, true)
  assert.equal(pwd.value, hiddenPasswordMarker(SECRET))
  assert.ok(!pwd.value.includes(SECRET))
  assert.equal((await provider.history(sid)).at(-1).params.value, hiddenPasswordMarker(SECRET))

  const user = await provider.setValue(sid, { target: { by: 'css', value: '#user' }, value: 'alice' })
  assert.equal(user.sensitive, false)
  assert.equal(user.value, 'alice')
  await provider.close(sid)
})

test('dsh_browser_type, dsh_browser_set_value and dsh_browser_fill redact password values without over-redacting ordinary inputs', async () => {
  let fp = 0
  const { tools, exec } = mountTools({
    execute: async () => ({ ok: true, value: `fp-${++fp}` }),
    type: async (_session, req) => ({ sensitive: req.target?.value === '#secret-field' }),
    setValue: async (_session, req) => req.target.value === '#secret-field'
      ? { method: 'input', value: hiddenPasswordMarker(String(req.value)), sensitive: true }
      : { method: 'input', value: String(req.value), sensitive: false },
    fillForm: async (_session, req) => ({
      fields: req.fields.map(f => f.selector === '#secret-field'
        ? { ok: true, target: '#secret-field', method: 'input', sensitive: true }
        : { ok: true, target: f.selector ?? '#user', method: 'input', sensitive: false }),
      submitted: false,
    }),
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://login.example.test/', surface: 'builtin' }, exec)

  // dsh_browser_type on password field (detected by actual DOM type even with non-obvious selector)
  const typeTool = tools.get('dsh_browser_type')
  const pwdTypeArgs = { target: { by: 'css', value: '#secret-field' }, text: SECRET }
  const pwdTypeVal = await typeTool.execute(pwdTypeArgs, exec)
  const pwdTypeText = typeTool.output.render(pwdTypeArgs, pwdTypeVal)[0].text
  assert.equal(pwdTypeVal.sensitive, true)
  assert.ok(!JSON.stringify(pwdTypeVal).includes(SECRET))
  assert.ok(!pwdTypeText.includes(SECRET))
  assert.match(pwdTypeText, /\[hidden password, 16 chars\]/)

  // dsh_browser_type on ordinary field (explicit sensitive: false overrides password-like id)
  const hintArgs = { target: { by: 'css', value: '#password_hint' }, text: 'first pet' }
  const hintVal = await typeTool.execute(hintArgs, exec)
  const hintText = typeTool.output.render(hintArgs, hintVal)[0].text
  assert.equal(hintVal.sensitive, false)
  assert.match(hintText, /Typed 9 chars\./)
  assert.doesNotMatch(hintText, /hidden password/)

  // dsh_browser_set_value on password vs ordinary field
  const setTool = tools.get('dsh_browser_set_value')
  const pwdSetArgs = { target: { by: 'css', value: '#secret-field' }, value: SECRET }
  const pwdSetVal = await setTool.execute(pwdSetArgs, exec)
  const pwdSetText = setTool.output.render(pwdSetArgs, pwdSetVal)[0].text
  assert.equal(pwdSetVal.sensitive, true)
  assert.equal(pwdSetVal.value, hiddenPasswordMarker(SECRET))
  assert.ok(!JSON.stringify(pwdSetVal).includes(SECRET))
  assert.ok(!pwdSetText.includes(SECRET))
  assert.match(pwdSetText, /\[hidden password, 16 chars\]/)

  const userSetArgs = { target: { by: 'css', value: '#username' }, value: 'alice' }
  const userSetVal = await setTool.execute(userSetArgs, exec)
  assert.equal(userSetVal.value, 'alice')
  assert.equal(userSetVal.sensitive, false)

  // dsh_browser_fill on mixed form
  const fillTool = tools.get('dsh_browser_fill')
  const fillArgs = {
    fields: [
      { selector: '#username', value: 'alice' },
      { selector: '#secret-field', value: SECRET },
    ],
  }
  const fillVal = await fillTool.execute(fillArgs, exec)
  const fillText = fillTool.output.render(fillArgs, fillVal)[0].text
  assert.ok(!JSON.stringify(fillVal).includes(SECRET))
  assert.ok(!fillText.includes(SECRET))
  assert.match(fillText, /OK #username \(input\)/)
  assert.match(fillText, /OK #secret-field \(input, \[hidden password, 16 chars\]\)/)
})

test('dsh_browser_do redacts password field and focused type steps while keeping ordinary step diagnostics', async () => {
  let activeSensitive = false
  const { tools, exec } = mountTools({
    click: async (_session, req) => {
      activeSensitive = req.target?.value === '#secret-field'
    },
    setValue: async (_session, req) => {
      const sensitive = req.target.value === '#secret-field'
      activeSensitive = sensitive
      return { method: 'input', value: sensitive ? hiddenPasswordMarker(String(req.value)) : String(req.value), sensitive }
    },
    type: async () => ({ sensitive: activeSensitive }),
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://login.example.test/', surface: 'builtin' }, exec)

  const doTool = tools.get('dsh_browser_do')
  const args = {
    steps: [
      { field: { target: { by: 'css', value: '#username' }, text: 'alice' } },
      { field: { target: { by: 'css', value: '#secret-field' }, text: SECRET } },
      { tap: { target: { by: 'css', value: '#secret-field' } } },
      { type: SECRET },
      { tap: { target: { by: 'css', value: '#search' } } },
      { type: 'public query' },
    ],
  }
  const result = await doTool.execute(args, exec)
  const rendered = doTool.output.render(args, result)[0].text
  assert.equal(result.ok, true)
  assert.ok(!JSON.stringify(result).includes(SECRET), 'do result JSON must not contain password plaintext')
  assert.ok(!rendered.includes(SECRET), 'do rendered text must not contain password plaintext')
  assert.equal(result.log[0].detail, '#username ← alice')
  assert.equal(result.log[1].detail, `#secret-field ← ${hiddenPasswordMarker(SECRET)}`)
  assert.equal(result.log[3].detail, hiddenPasswordMarker(SECRET))
  assert.equal(result.log[5].detail, 'public query')
})

test('dsh_browser_code redacts password values across output, error traces, and cancelled finalizeContent', async () => {
  const { tools, exec } = mountTools({
    type: async (_session, req) => {
      if (req.target?.value === '#broken-password') {
        throw new Error(`insert failed for ${req.text}`)
      }
      return { sensitive: req.target?.value === '#pwd' }
    },
    setValue: async (_session, req) => req.target.value === '#pwd'
      ? { method: 'input', value: hiddenPasswordMarker(String(req.value)), sensitive: true }
      : { method: 'input', value: String(req.value), sensitive: false },
    execute: async (_session, req) => {
      if (String(req.script).includes('__dsh_probe')) return { ok: true, value: 'true' }
      return { ok: true, value: 'fp-code' }
    },
  }, { surface: 'code' })

  const codeTool = tools.get('dsh_browser_code')
  await codeTool.execute({ code: `await call('open', { url: 'https://login.example.test/', surface: 'builtin' })` }, exec)

  // 1. Successful password set_value + type + ordinary set_value
  const okRun = await codeTool.execute({
    code: `
      const u = await tools.dsh_browser_set_value({ target: { by: 'css', value: '#username' }, value: 'alice' })
      const p = await tools.dsh_browser_set_value({ target: { by: 'css', value: '#pwd' }, value: ${JSON.stringify(SECRET)} })
      const t = await type('#pwd', ${JSON.stringify(SECRET)})
      print('user=' + u.value)
      ({ p, t })
    `,
  }, exec)
  assert.equal(okRun.ok, true, okRun.output)
  assert.ok(!okRun.output.includes(SECRET))
  assert.ok(!JSON.stringify(okRun).includes(SECRET))
  assert.match(okRun.output, /user=alice/)
  assert.match(okRun.output, /\[hidden password, 16 chars\]/)

  // 2. Failing password call scrubs error message in trace and output
  const errRun = await codeTool.execute({
    code: `await type('#broken-password', ${JSON.stringify(SECRET)})`,
  }, exec)
  assert.equal(errRun.ok, false)
  assert.ok(!errRun.output.includes(SECRET))
  assert.ok(!JSON.stringify(errRun.trace).includes(SECRET))
  assert.match(errRun.output, /\[hidden password, 16 chars\]/)

  // 3. Cancelled cell finalizeContent preserves partial output/trace without leaking password plaintext
  const abortController = new AbortController()
  const cancelExec = { ...exec, callId: 'cancel-pwd-cell', signal: abortController.signal }
  const pending = codeTool.execute({
    code: `
      await type('#pwd', ${JSON.stringify(SECRET)})
      print('echoed ' + ${JSON.stringify(SECRET)})
      await sleep(5000)
    `,
  }, cancelExec)
  await new Promise(resolve => setTimeout(resolve, 250))
  abortController.abort(new Error('cancelled by user'))
  const cancelled = await pending
  assert.equal(cancelled.ok, false)
  assert.ok(!cancelled.output.includes(SECRET))
  const finalized = codeTool.finalizeContent(cancelExec, { isError: true })
  assert.ok(Array.isArray(finalized) && finalized.length > 0)
  const finalizedText = finalized.map(block => block.text ?? '').join('\n')
  assert.ok(!finalizedText.includes(SECRET), 'finalizeContent must not contain password plaintext')
  assert.match(finalizedText, /\[hidden password, 16 chars\]/)

  // 4. JSON-escaped passwords (quotes/backslashes) are also redacted from worker-formatted JSON output
  const trickySecret = 'p"a\\s\nword'
  const escapedRun = await codeTool.execute({
    code: `
      await type('#pwd', ${JSON.stringify(trickySecret)})
      print({ leaked: ${JSON.stringify(trickySecret)} })
    `,
  }, exec)
  assert.equal(escapedRun.ok, true)
  assert.ok(!escapedRun.output.includes(trickySecret))
  assert.ok(!escapedRun.output.includes(JSON.stringify(trickySecret).slice(1, -1)))
  assert.match(escapedRun.output, /\[hidden password, 10 chars\]/)

  // 5. Confirmed short passwords (< 4 chars) are redacted at token boundaries (including JSON-escaped whitespace) without corrupting unrelated IDs
  const shortPin = '739'
  const shortRun = await codeTool.execute({
    code: `
      await type('#pwd', ${JSON.stringify(shortPin)})
      print('pin=' + ${JSON.stringify(shortPin)} + ' order=ORDER-73945')
      print({ tabbed: '\\t' + ${JSON.stringify(shortPin)} })
    `,
  }, exec)
  assert.equal(shortRun.ok, true)
  assert.match(shortRun.output, /pin=\[hidden password, 3 chars\]/)
  assert.match(shortRun.output, /\\t\[hidden password, 3 chars\]/)
  assert.match(shortRun.output, /order=ORDER-73945/)

  // 6. Ordinary inputs with password-like ids (sensitive: false) or values ("password reset") are NOT over-redacted
  const ordinaryRun = await codeTool.execute({
    code: `
      await type('#password_hint', 'first pet')
      await fill([{ selector: '#subject', value: 'password reset' }])
      print('hint=first pet subject=password reset')
    `,
  }, exec)
  assert.equal(ordinaryRun.ok, true, ordinaryRun.output)
  assert.match(ordinaryRun.output, /hint=first pet subject=password reset/)
})
