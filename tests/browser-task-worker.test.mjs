import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browserTaskTools } from '../lib/tool-browser/tools-tasks.js'
import { openBrowserTaskJournal } from '../lib/tool-browser/task-journal.js'
import { assertAllowed, createState } from '../lib/tool-browser/state.js'

const scope = { ctx: { effect() {} }, timeoutMs: 1000 }
const workspace = mkdtempSync(join(tmpdir(), 'dsh-browser-task-journal-'))
const agent = id => ({ agent: { id, session: { header: { cwd: workspace } } } })
const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0)) }

test('browser task worker runs cells asynchronously, steers, stops and retains output', async () => {
  const calls = []
  const tools = browserTaskTools(scope, () => ({ async execute(args, exec) {
    calls.push({ code: args.code, agent: exec.agent.id })
    return { ok: true, output: `finished ${args.code}` }
  } }))
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  const started = await byName.dsh_browser_task_start.execute({ code: 'one' }, agent('task'))
  assert.match(started.taskId, /^bt/)
  await tick()
  let status = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(status.status, 'completed')
  assert.equal(status.output, 'finished one')
  assert.equal(calls[0].agent.endsWith(`:worker:${started.taskId}`), true, 'worker uses an isolated retained session key')
  await byName.dsh_browser_task_steer.execute({ taskId: started.taskId, code: 'two' }, agent('task'))
  await tick()
  status = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(status.output, 'finished one\nfinished two')
  assert.equal(status.outputTruncated, false)
  assert.equal(status.journalPath, started.journalPath)
  assert.equal(status.journalPath.startsWith(workspace), true)
  const journal = readFileSync(status.journalPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(journal.filter(row => row.type === 'output').map(row => row.text), ['finished one', 'finished two'])
  assert.equal(journal.some(row => row.type === 'status' && row.status === 'completed'), true)
  assert.equal(journal.find(row => row.type === 'start')?.code, 'one')
  assert.equal(journal.find(row => row.type === 'steer')?.code, 'two')
  assert.deepEqual(calls.map(row => row.code), ['one', 'two'])
  const stopped = await byName.dsh_browser_task_stop.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(stopped.status, 'stopped')
})


test('the durable journal retains evidence after the in-memory output tail truncates', async () => {
  const tools = browserTaskTools(scope, () => ({ async execute(_args, exec) {
    for (let i = 0; i < 24; i++) exec.browserCodeProgress({ type: 'log', text: `row-${String(i).padStart(2, '0')}-${'x'.repeat(1000)}` })
    return { ok: true, output: 'complete' }
  } }))
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  const started = await byName.dsh_browser_task_start.execute({ code: 'large' }, agent('task'))
  await tick()
  const status = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(status.status, 'completed')
  assert.equal(status.outputTruncated, true)
  assert.equal(status.output.includes('row-00-'), false, 'the memory tail really did evict the first evidence row')
  assert.equal(readFileSync(status.journalPath, 'utf8').includes('row-00-'), true, 'the journal still holds that evidence')
})


test('the task journal caps huge output events and surfaces write failures', async () => {
  const huge = await openBrowserTaskJournal(scope.ctx, 'huge-output', agent('task'))
  const text = 'x'.repeat(263_000)
  assert.equal(huge.record(1, 'output', { text }), 'written')
  await huge.flush()
  const event = JSON.parse(readFileSync(huge.path, 'utf8').trim())
  assert.equal(event.eventTruncated, true)
  assert.equal(event.text.length < text.length, true)

  const capped = await openBrowserTaskJournal(scope.ctx, 'journal-cap', agent('task'))
  let writes = 0
  let result = 'written'
  while (writes < 40 && result === 'written') {
    writes += 1
    result = capped.record(writes, 'output', { text })
  }
  assert.equal(result, 'truncated')
  assert.equal(capped.record(writes + 1, 'output', { text: 'after cap' }), 'already-truncated')
  await capped.flush()
  const rows = readFileSync(capped.path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.at(-1)?.type, 'journal-truncated')
  assert.equal(capped.truncated, true)

  const failed = await openBrowserTaskJournal(scope.ctx, 'write-failure', agent('task'))
  rmSync(failed.directory, { recursive: true, force: true })
  assert.equal(failed.record(1, 'output', { text: 'lost' }), 'written')
  await failed.flush()
  assert.match(failed.error ?? '', /ENOENT/u)
})


test('the task journal refuses a workspace symlink escape', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-browser-journal-escape-'))
  const outside = join(root, 'outside')
  const inside = join(root, 'inside')
  mkdirSync(outside, { recursive: true })
  mkdirSync(inside, { recursive: true })
  symlinkSync(outside, join(inside, '.dsh-browser'), 'dir')
  const tools = browserTaskTools(scope, () => ({ async execute() { return { ok: true, output: 'done' } } }))
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  const exec = { agent: { id: 'task', session: { header: { cwd: inside } } } }
  await assert.rejects(byName.dsh_browser_task_start.execute({ code: 'one' }, exec), /outside the task workspace/)
})

test('browser task worker omits an absent cell timeout instead of passing undefined', async () => {
  const seen = []
  const tools = browserTaskTools(scope, () => ({ async execute(args) { seen.push(args); return { ok: true, output: 'done' } } }))
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  await byName.dsh_browser_task_start.execute({ code: 'one' }, agent('task'))
  await tick()
  assert.deepEqual(Object.keys(seen[0]).sort(), ['code'])
})

test('browser task worker exposes and answers a worker-side question', async () => {
  const tools = browserTaskTools(scope, () => ({ async execute(args, exec) {
    if (args.code === 'ask') {
      const questionTool = tools.find(tool => tool.name === 'dsh_browser_task_question')
      const answer = await questionTool.execute({ question: 'which account?' }, exec)
      return { ok: true, output: `answered ${answer.answer}` }
    }
    return { ok: true, output: 'done' }
  } }))
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  const started = await byName.dsh_browser_task_start.execute({ code: 'ask' }, agent('task'))
  for (let i = 0; i < 20; i++) {
    const row = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
    if (row.status === 'question') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  const waiting = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(waiting.status, 'question')
  assert.equal(waiting.question, 'which account?')
  await byName.dsh_browser_task_answer.execute({ taskId: started.taskId, answer: 'work' }, agent('task'))
  await tick()
  const done = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(done.status, 'completed')
  assert.equal(done.output, 'answered work')
})

test('browser task worker keeps ownership, fails honestly without a runner, and rejects outside questions', async () => {
  const tools = browserTaskTools(scope, () => undefined)
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  const started = await byName.dsh_browser_task_start.execute({ code: 'one' }, agent('owner'))
  await tick()
  const failed = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('owner'))
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /unavailable/u)
  await assert.rejects(byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('other')), /unknown browser task/u)
  await assert.rejects(byName.dsh_browser_task_steer.execute({ taskId: started.taskId, code: 'x' }, agent('other')), /unknown browser task/u)
  await assert.rejects(byName.dsh_browser_task_stop.execute({ taskId: started.taskId }, agent('other')), /unknown browser task/u)
  await assert.rejects(byName.dsh_browser_task_question.execute({ question: 'outside' }, agent('owner')), /inside a browser worker/u)
})

test('browser task worker collects soft-deadline continuations before completion', async () => {
  const calls = []
  const tools = browserTaskTools(scope, () => ({ async execute(args) {
    calls.push(args.code)
    return calls.length === 1
      ? { ok: true, output: '[cell reached its 1ms soft deadline but is still running; collect it]' }
      : { ok: true, output: 'final output' }
  } }))
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  const started = await byName.dsh_browser_task_start.execute({ code: 'long' }, agent('task'))
  await new Promise(resolve => setTimeout(resolve, 150))
  const status = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(status.status, 'completed')
  assert.equal(status.output, 'final output')
  assert.deepEqual(calls, ['long', ''], 'the worker collects the continuing cell before reporting completion')
})

test('browser task worker streams progress and waitMs wakes on completion', async () => {
  let release
  const tools = browserTaskTools(scope, () => ({ async execute(_args, exec) {
    exec.browserCodeProgress({ type: 'log', text: 'partial rows: 10' })
    exec.browserCodeProgress({ type: 'call', tool: 'dsh_browser_open', status: 'started' })
    await new Promise(resolve => { release = resolve })
    exec.browserCodeProgress({ type: 'call', tool: 'dsh_browser_open', status: 'ok' })
    exec.browserCodeProgress({ type: 'log', text: 'partial rows: 20' })
    return { ok: true, output: 'partial rows: 10\npartial rows: 20' }
  } }))
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  const started = await byName.dsh_browser_task_start.execute({ code: 'scan' }, agent('task'))
  for (let i = 0; i < 20; i++) {
    const row = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
    if (row.output.includes('partial rows: 10')) break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  const running = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(running.status, 'running')
  assert.match(running.output, /partial rows: 10/u)
  assert.deepEqual(running.activity.map(row => `${row.tool}:${row.status}`), ['dsh_browser_open:started'])
  const waiting = byName.dsh_browser_task_status.execute({ taskId: started.taskId, waitMs: 1000, sinceRevision: running.revision }, agent('task'))
  release()
  const progressed = await waiting
  assert.equal(progressed.revision > running.revision, true)
  assert.match(progressed.output, /partial rows: 20/u)
  assert.deepEqual(progressed.activity.map(row => `${row.tool}:${row.status}`), ['dsh_browser_open:started', 'dsh_browser_open:ok'])
  const done = await byName.dsh_browser_task_status.execute({ taskId: started.taskId, waitMs: 1000, sinceRevision: progressed.revision }, agent('task'))
  assert.equal(done.status, 'completed')
})

test('a queued steer keeps the worker running instead of exposing a false completed gap', async () => {
  const releases = new Map()
  const tools = browserTaskTools(scope, () => ({ async execute(args) {
    await new Promise(resolve => releases.set(args.code, resolve))
    return { ok: true, output: `${args.code} done` }
  } }))
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  const started = await byName.dsh_browser_task_start.execute({ code: 'one' }, agent('task'))
  await tick()
  assert.equal(releases.has('one'), true, 'the first cell starts')
  await byName.dsh_browser_task_steer.execute({ taskId: started.taskId, code: 'two' }, agent('task'))
  releases.get('one')?.()
  await tick()
  assert.equal(releases.has('two'), true, 'the queued steer starts after the first cell')
  const between = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(between.status, 'running')
  const waiting = byName.dsh_browser_task_status.execute({ taskId: started.taskId, waitMs: 1000, sinceRevision: between.revision }, agent('task'))
  releases.get('two')?.()
  const done = await waiting
  assert.equal(done.status, 'completed')
  assert.match(done.output, /one done[\s\S]*two done/u)
})

test('worker keys inherit the controlling task action restriction', () => {
  const state = createState()
  state.restrictedByTask.set('owner', ['dsh_browser_click'])
  assertAllowed(state, 'dsh_browser_click', 'owner:worker:bt0123456789ab')
  assert.throws(() => assertAllowed(state, 'dsh_browser_input', 'owner:worker:bt0123456789ab'), /restricted/u)
})


test('stopping continuation collection preserves stopped rather than failure', async () => {
  const tools = browserTaskTools(scope, () => ({ async execute(args) {
    return args.code === 'long'
      ? { ok: true, output: '[cell reached its 1ms soft deadline but is still running; collect it]' }
      : { ok: false, output: 'Error: cell aborted' }
  } }))
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  const started = await byName.dsh_browser_task_start.execute({ code: 'long' }, agent('task'))
  await tick()
  await byName.dsh_browser_task_stop.execute({ taskId: started.taskId }, agent('task'))
  await new Promise(resolve => setTimeout(resolve, 150))
  const status = await byName.dsh_browser_task_status.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(status.status, 'stopped')
})


test('browser task worker enforces required deliverables and preserves partial evidence manifest', async () => {
  const tools = browserTaskTools(scope, () => ({ async execute(args, exec) {
    if (args.code === 'partial') {
      exec.browserCodeProgress({ type: 'artifact', relativePath: 'data/partial.json', path: join(workspace, 'data/partial.json'), bytes: 20, sha256: 'abc' })
      return { ok: true, output: 'collected rows' }
    }
    exec.browserCodeProgress({ type: 'artifact', relativePath: 'result.json', path: join(workspace, 'result.json'), bytes: 20, sha256: 'def' })
    exec.browserCodeProgress({ type: 'artifact', relativePath: 'analysis.md', path: join(workspace, 'analysis.md'), bytes: 30, sha256: 'ghi' })
    return { ok: true, output: 'done' }
  } }))
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  const missing = await byName.dsh_browser_task_start.execute({ code: 'partial', deliverables: ['data/partial.json', 'analysis.md'] }, agent('task'))
  await tick()
  const failed = await byName.dsh_browser_task_status.execute({ taskId: missing.taskId }, agent('task'))
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /missing required deliverable/)
  assert.deepEqual(failed.missingDeliverables, ['analysis.md'])
  assert.equal(failed.artifacts.length, 1)
  const failedManifest = JSON.parse(readFileSync(failed.deliverableManifestPath, 'utf8'))
  assert.equal(failedManifest.complete, false)
  assert.equal(failedManifest.artifacts[0].relativePath, 'data/partial.json')

  const complete = await byName.dsh_browser_task_start.execute({ code: 'complete', deliverables: ['result.json', 'analysis.md'] }, agent('task'))
  await tick()
  const done = await byName.dsh_browser_task_status.execute({ taskId: complete.taskId }, agent('task'))
  assert.equal(done.status, 'completed')
  assert.deepEqual(done.missingDeliverables, [])
  assert.equal(JSON.parse(readFileSync(done.deliverableManifestPath, 'utf8')).complete, true)
})
