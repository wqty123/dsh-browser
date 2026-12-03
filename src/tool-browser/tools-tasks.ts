import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { taskKey, type ToolScope, type ToolDefinition } from './state.ts'
import type { CatalogTool } from './code-tool.ts'

interface WorkerTask {
  id: string; owner: string; workerKey: string; controller: AbortController
  status: 'running'|'question'|'completed'|'failed'|'stopped'
  output: string; error?: string; question?: string; answer?: string; steers: number
  chain: Promise<void>; stopped: boolean; ownerExec: Record<string, unknown>; answerQuestion?: (answer: string) => void
}

export function browserTaskTools(scope: ToolScope, getCodeTool: () => CatalogTool | undefined) {
  const { timeoutMs } = scope
  const tasks = new Map<string, WorkerTask>()
  const byWorkerKey = new Map<string, WorkerTask>()
  const publicRow = (task: WorkerTask) => ({ taskId: task.id, status: task.status, output: task.output.slice(-4000), error: task.error ?? null, question: task.question ?? null, steers: task.steers })
  const renderRow = (_args: never, value: ReturnType<typeof publicRow>) => [{ type: 'text' as const, text: [`task ${value.taskId}: ${value.status}`, value.question ? `question: ${value.question}` : '', value.error ? `error: ${value.error}` : '', value.output].filter(Boolean).join('\n') }]
  const find = (id: string, exec: never): WorkerTask => {
    const task = tasks.get(id)
    if (task === undefined || task.owner !== taskKey(exec as { agent?: { id?: string } })) throw new Error(`unknown browser task "${id}"`)
    return task
  }
  const enqueue = (task: WorkerTask, code: string, cellTimeoutMs: number | undefined): void => {
    task.chain = task.chain.then(async () => {
      if (task.stopped) { task.status = 'stopped'; return }
      const tool = getCodeTool()
      if (tool === undefined) { task.status = 'failed'; task.error = 'dsh_browser_code is unavailable on this surface'; return }
      task.status = 'running'
      const execLike = { ...task.ownerExec, agent: { ...(task.ownerExec.agent ?? {}), id: task.workerKey }, signal: task.controller.signal }
      try {
        let cell = code
        let value = await tool.execute({ code: cell, timeoutMs: cellTimeoutMs } as never, execLike as never) as { output?: string; ok?: boolean }
        while (String(value.output ?? '').includes('soft deadline but is still running') && !task.stopped) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 100)
            task.controller.signal.addEventListener('abort', () => { clearTimeout(timer); reject(task.controller.signal.reason) }, { once: true })
          })
          cell = ''
          value = await tool.execute({ code: cell } as never, execLike as never) as { output?: string; ok?: boolean }
        }
        task.output = String(value.output ?? '')
        task.status = task.stopped ? 'stopped' : value.ok === false ? 'failed' : 'completed'
        if (!task.stopped && value.ok === false) task.error = task.output.split('\n').find(line => line.startsWith('Error:')) ?? 'worker cell failed'
      } catch (error) {
        task.status = task.stopped ? 'stopped' : 'failed'
        task.error = error instanceof Error ? error.message : String(error)
      }
    })
  }
  const tools: ToolDefinition[] = []
  tools.push(defineTool({
    name: 'dsh_browser_task_start',
    description: 'Start a background browser worker cell and return immediately with a task_id. The worker has an isolated retained browser session/tabs under that task id. Use task_status to collect output, task_steer to queue a follow-up cell, task_stop to cancel, and task_question/task_answer for explicit human-input gates.',
    parameters: { code: { type: 'string', required: true, description: 'Initial dsh_browser_code JavaScript cell.' }, timeoutMs: { type: 'number', description: 'Optional cell soft deadline.' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { taskId: { type: 'string', required: true }, status: { type: 'string', required: true } } }, render: (_args, value) => [{ type: 'text', text: `browser task ${value.taskId} started` }] },
    timeoutMs, isConcurrencySafe: () => false,
    async execute(args, exec) {
      const id = `bt${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const owner = String((exec as { agent?: { id?: string } }).agent?.id ?? 'default')
      const task: WorkerTask = { id, owner, workerKey: `${owner}:worker:${id}`, controller: new AbortController(), status: 'running', output: '', steers: 0, chain: Promise.resolve(), stopped: false, ownerExec: exec as unknown as Record<string, unknown> }
      tasks.set(id, task); byWorkerKey.set(task.workerKey, task)
      enqueue(task, String(args.code ?? ''), typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined)
      return { taskId: id, status: 'running' }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_task_status', description: 'Read a background browser task status, question, error and retained output tail.',
    parameters: { taskId: { type: 'string', required: true, description: 'Task id from dsh_browser_task_start.' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderRow as never }, timeoutMs, isConcurrencySafe: () => true,
    async execute(args, exec) { return publicRow(find(String(args.taskId ?? ''), exec as never)) },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_task_steer', description: 'Queue a follow-up JavaScript cell on a running background browser worker. It runs after the current cell; use stop for immediate cancellation.',
    parameters: { taskId: { type: 'string', required: true, description: 'Task id.' }, code: { type: 'string', required: true, description: 'Follow-up cell.' }, timeoutMs: { type: 'number', description: 'Optional cell soft deadline.' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { taskId: { type: 'string', required: true }, status: { type: 'string', required: true }, steers: { type: 'number', required: true } } }, render: (_args, value) => [{ type: 'text', text: `queued steer ${value.steers} for browser task ${value.taskId}` }] },
    timeoutMs, isConcurrencySafe: () => false,
    async execute(args, exec) { const task = find(String(args.taskId ?? ''), exec as never); if (task.stopped) throw new Error('browser task is stopped'); task.steers += 1; enqueue(task, String(args.code ?? ''), typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined); return { taskId: task.id, status: 'queued', steers: task.steers } },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_task_stop', description: 'Cancel a background browser worker and prevent queued steers from running. Browser tabs are retained for inspection.',
    parameters: { taskId: { type: 'string', required: true, description: 'Task id.' }, reason: { type: 'string', description: 'Stop reason.' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderRow as never }, timeoutMs, isConcurrencySafe: () => false,
    async execute(args, exec) { const task = find(String(args.taskId ?? ''), exec as never); task.stopped = true; task.status = 'stopped'; task.controller.abort(new Error(String(args.reason ?? 'browser task stopped'))); task.answerQuestion?.('') ; return publicRow(task) },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_task_question', description: 'Worker-side question gate. A worker cell may call this through tools.dsh_browser_task_question; it pauses the worker until dsh_browser_task_answer supplies an answer.',
    parameters: { question: { type: 'string', required: true, description: 'Question for the human or controlling agent.' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { answer: { type: 'string', required: true } } }, render: (_args, value) => [{ type: 'text', text: `answer: ${value.answer}` }] },
    timeoutMs: 10 * 60_000, isConcurrencySafe: () => false,
    async execute(args, exec) {
      const key = String((exec as { agent?: { id?: string } }).agent?.id ?? '')
      const task = byWorkerKey.get(key)
      if (task === undefined) throw new Error('dsh_browser_task_question may only be called inside a browser worker task')
      task.question = String(args.question ?? ''); task.status = 'question'
      return { answer: await new Promise<string>((resolve, reject) => { task.answerQuestion = resolve; task.controller.signal.addEventListener('abort', () => reject(task.controller.signal.reason), { once: true }) }) }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_task_answer', description: 'Answer a background browser worker question exposed by task_status.',
    parameters: { taskId: { type: 'string', required: true, description: 'Task id.' }, answer: { type: 'string', required: true, description: 'Answer text.' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { taskId: { type: 'string', required: true }, status: { type: 'string', required: true } } }, render: (_args, value) => [{ type: 'text', text: `answered browser task ${value.taskId}` }] },
    timeoutMs, isConcurrencySafe: () => false,
    async execute(args, exec) { const task = find(String(args.taskId ?? ''), exec as never); if (task.answerQuestion === undefined) throw new Error('browser task is not waiting for an answer'); task.answer = String(args.answer ?? ''); const resolve = task.answerQuestion; task.answerQuestion = undefined; task.question = undefined; task.status = 'running'; resolve(task.answer); return { taskId: task.id, status: 'running' } },
  }))
  scope.ctx.effect(() => () => { for (const task of tasks.values()) { task.stopped = true; task.controller.abort(new Error('browser plugin disposed')) } })
  return tools
}
