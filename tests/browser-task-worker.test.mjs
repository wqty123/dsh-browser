import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browserTaskTools } from '../lib/tool-browser/tools-tasks.js'

const scope = { ctx: { effect() {} }, timeoutMs: 1000 }
const agent = id => ({ agent: { id } })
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
  assert.equal(status.output, 'finished two')
  assert.deepEqual(calls.map(row => row.code), ['one', 'two'])
  const stopped = await byName.dsh_browser_task_stop.execute({ taskId: started.taskId }, agent('task'))
  assert.equal(stopped.status, 'stopped')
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
