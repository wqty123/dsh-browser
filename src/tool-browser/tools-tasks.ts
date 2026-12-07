import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { isAbsolute, join, normalize, sep } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { taskKey, type ToolScope, type ToolDefinition } from './state.ts'
import type { CatalogTool } from './code-tool.ts'
import { openBrowserTaskJournal, type BrowserTaskJournal } from './task-journal.ts'

interface ActivityEntry {
  readonly [key: string]: string | number
  readonly tool: string
  readonly status: 'started' | 'ok' | 'error'
  readonly error: string
  readonly at: number
}

interface WorkerTask {
  id: string; owner: string; workerKey: string; controller: AbortController
  status: 'running'|'question'|'completed'|'failed'|'stopped'
  output: string; outputChars: number; outputWasTruncated: boolean; activity: ActivityEntry[]; revision: number
  error?: string; question?: string; answer?: string; steers: number
  chain: Promise<void>; stopped: boolean; pendingCells: number; ownerExec: Record<string, unknown>; answerQuestion?: (answer: string) => void
  deliverables: readonly string[]; artifacts: Map<string, { path: string; bytes: number; sha256: string; writes: number }>; deliverableManifestPath?: string
  waiters: Set<() => void>
  journal: BrowserTaskJournal
}

const OUTPUT_KEEP_CHARS = 20_000
const STATUS_OUTPUT_CHARS = 6_000
const MAX_STATUS_WAIT_MS = 30_000
const TERMINAL = new Set(['completed', 'failed', 'stopped'])


function deliverableList(value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20) throw new Error('deliverables must be an array of at most 20 relative artifact paths')
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') throw new Error('deliverables entries must be non-empty relative artifact paths')
    const path = normalize(item.trim())
    if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`) || path.includes('\0')) throw new Error(`deliverable path escapes the task workspace: ${JSON.stringify(item)}`)
    if (!out.includes(path)) out.push(path)
  }
  return out
}

export function browserTaskTools(scope: ToolScope, getCodeTool: () => CatalogTool | undefined) {
  const { timeoutMs } = scope
  const tasks = new Map<string, WorkerTask>()
  const byWorkerKey = new Map<string, WorkerTask>()
  const publicRow = (task: WorkerTask) => ({
    taskId: task.id,
    status: task.status,
    revision: task.revision,
    output: task.output.slice(-STATUS_OUTPUT_CHARS),
    outputChars: task.outputChars,
    outputTruncated: task.outputWasTruncated,
    activity: task.activity.slice(-12),
    journalPath: task.journal.path,
    journalDirectory: task.journal.directory,
    journalTruncated: task.journal.truncated,
    journalError: task.journal.error ?? null,
    deliverables: [...task.deliverables],
    artifacts: [...task.artifacts.entries()].map(([relativePath, row]) => ({ relativePath, ...row })),
    missingDeliverables: task.deliverables.filter(path => !task.artifacts.has(path)),
    deliverableManifestPath: task.deliverableManifestPath ?? null,
    error: task.error ?? null,
    question: task.question ?? null,
    steers: task.steers,
  })
  const renderRow = (_args: never, value: ReturnType<typeof publicRow>) => [{ type: 'text' as const, text: [`task ${value.taskId}: ${value.status} (revision ${value.revision})`, `journal: ${value.journalPath}`, value.question ? `question: ${value.question}` : '', value.error ? `error: ${value.error}` : '', value.output].filter(Boolean).join('\n') }]
  const touch = (task: WorkerTask): void => {
    task.revision += 1
    const waiters = [...task.waiters]
    task.waiters.clear()
    for (const wake of waiters) wake()
  }
  const journalEvent = (task: WorkerTask, type: string, payload: Record<string, unknown> = {}): void => {
    if (task.journal.record(task.revision, type, payload) === 'truncated') touch(task)
  }
  const flushJournal = async (task: WorkerTask): Promise<void> => {
    await task.journal.flush()
  }
  const appendOutput = (task: WorkerTask, text: string): void => {
    if (text.trim() === '') return
    journalEvent(task, 'output', { text })
    task.outputChars += text.length + 1
    task.output = `${task.output === '' ? '' : `${task.output}\n`}${text}`
    if (task.output.length > OUTPUT_KEEP_CHARS) {
      task.output = task.output.slice(task.output.length - OUTPUT_KEEP_CHARS)
      task.outputWasTruncated = true
    }
    touch(task)
  }
  const activity = (task: WorkerTask, entry: { readonly tool: string; readonly status: 'started' | 'ok' | 'error'; readonly error: string }): void => {
    journalEvent(task, 'activity', entry)
    task.activity.push({ ...entry, at: Date.now() })
    if (task.activity.length > 32) task.activity.splice(0, task.activity.length - 32)
    touch(task)
  }
  const setStatus = (task: WorkerTask, status: WorkerTask['status']): void => {
    if (task.status !== status) {
      task.status = status
      journalEvent(task, 'status', { status })
      touch(task)
    }
  }
  const find = (id: string, exec: never): WorkerTask => {
    const task = tasks.get(id)
    if (task === undefined || task.owner !== taskKey(exec as { agent?: { id?: string } })) throw new Error(`unknown browser task "${id}"`)
    return task
  }
  const artifactRows = (task: WorkerTask): Array<Record<string, unknown>> => [...task.artifacts.entries()].map(([relativePath, row]) => ({ relativePath, ...row }))
  const missingDeliverables = (task: WorkerTask): string[] => task.deliverables.filter(path => !task.artifacts.has(path))
  const writeDeliverableManifest = async (task: WorkerTask, terminalStatus: string): Promise<void> => {
    if (task.deliverables.length === 0) return
    const missing = missingDeliverables(task)
    const manifest = { taskId: task.id, status: terminalStatus, complete: missing.length === 0, deliverables: [...task.deliverables], artifacts: artifactRows(task), missingDeliverables: missing, journalPath: task.journal.path }
    const path = join(task.journal.directory, 'deliverables-manifest.json')
    await writeFile(path, JSON.stringify(manifest, null, 2))
    task.deliverableManifestPath = path
    journalEvent(task, 'deliverable-manifest', { path, missingDeliverables: missing, complete: missing.length === 0 })
  }
  const finalizeDeliverables = async (task: WorkerTask, outcome: 'completed' | 'failed' | 'stopped'): Promise<'completed' | 'failed' | 'stopped'> => {
    if (task.deliverables.length === 0) return outcome
    try { await writeDeliverableManifest(task, outcome) } catch (error) {
      task.error = `deliverable manifest failed: ${error instanceof Error ? error.message : String(error)}`
      return 'failed'
    }
    const missing = missingDeliverables(task)
    if (outcome === 'completed' && missing.length > 0) {
      task.error = `missing required deliverable(s): ${missing.join(', ')}; partial evidence is in ${task.deliverableManifestPath ?? task.journal.directory}`
      appendOutput(task, `Error: ${task.error}`)
      return 'failed'
    }
    return outcome
  }
  const finishCell = (task: WorkerTask, outcome: 'completed' | 'failed' | 'stopped'): void => {
    task.pendingCells = Math.max(0, task.pendingCells - 1)
    const before = task.status
    setStatus(task, task.stopped ? 'stopped' : task.pendingCells > 0 ? 'running' : outcome)
    if (task.status === before) touch(task)
  }
  const enqueue = (task: WorkerTask, code: string, cellTimeoutMs: number | undefined): void => {
    task.pendingCells += 1
    task.chain = task.chain.then(async () => {
      if (task.stopped) { finishCell(task, 'stopped'); return }
      const tool = getCodeTool()
      if (tool === undefined) { task.error = 'dsh_browser_code is unavailable on this surface'; finishCell(task, await finalizeDeliverables(task, 'failed')); return }
      setStatus(task, 'running')
      let streamed = false
      const progress = (event: { type: 'log'; text: string } | { type: 'call'; tool: string; status: 'started' | 'ok' | 'error'; error?: string } | { type: 'artifact'; path: string; relativePath: string; bytes: number; sha256: string }): void => {
        if (event.type === 'log') {
          streamed = true
          appendOutput(task, event.text)
        } else if (event.type === 'artifact') {
          const existing = task.artifacts.get(event.relativePath)
          task.artifacts.set(event.relativePath, { path: event.path, bytes: event.bytes, sha256: event.sha256, writes: (existing?.writes ?? 0) + 1 })
          journalEvent(task, 'artifact', { relativePath: event.relativePath, path: event.path, bytes: event.bytes, sha256: event.sha256 })
          touch(task)
        } else {
          activity(task, { tool: event.tool, status: event.status, error: event.error ?? '' })
        }
      }
      const execLike = {
        ...task.ownerExec,
        agent: { ...(task.ownerExec.agent ?? {}), id: task.workerKey },
        signal: task.controller.signal,
        browserCodeProgress: progress,
      }
      try {
        const executeCell = async (cell: string, timeout: number | undefined): Promise<{ output?: string; ok?: boolean }> => {
          const cellArgs = timeout === undefined ? { code: cell } : { code: cell, timeoutMs: timeout }
          return await tool.execute(cellArgs as never, execLike as never) as { output?: string; ok?: boolean }
        }
        let cell = code
        let value = await executeCell(cell, cellTimeoutMs)
        while (String(value.output ?? '').includes('soft deadline but is still running') && !task.stopped) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 100)
            task.controller.signal.addEventListener('abort', () => { clearTimeout(timer); reject(task.controller.signal.reason) }, { once: true })
          })
          cell = ''
          value = await tool.execute({ code: cell } as never, execLike as never) as { output?: string; ok?: boolean }
        }
        const finalOutput = String(value.output ?? '')
        if (!streamed) appendOutput(task, finalOutput)
        else if (value.ok === false) {
          const errorLine = finalOutput.split('\n').find(line => line.startsWith('Error:'))
          if (errorLine !== undefined && !task.output.endsWith(errorLine)) appendOutput(task, errorLine)
        }
        if (!task.stopped && value.ok === false) task.error = finalOutput.split('\n').find(line => line.startsWith('Error:')) ?? 'worker cell failed'
        finishCell(task, await finalizeDeliverables(task, value.ok === false ? 'failed' : 'completed'))
      } catch (error) {
        task.error = error instanceof Error ? error.message : String(error)
        if (!task.stopped) appendOutput(task, `Error: ${task.error}`)
        finishCell(task, await finalizeDeliverables(task, 'failed'))
      }
    })
  }
  const waitForChange = async (task: WorkerTask, sinceRevision: number, waitMs: number): Promise<void> => {
    if (waitMs <= 0 || task.revision !== sinceRevision || TERMINAL.has(task.status) || task.status === 'question') return
    await new Promise<void>(resolve => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (): void => {
        if (done) return
        done = true
        if (timer !== undefined) clearTimeout(timer)
        task.waiters.delete(finish)
        resolve()
      }
      timer = setTimeout(finish, waitMs)
      timer.unref?.()
      task.waiters.add(finish)
    })
  }
  const tools: ToolDefinition[] = []
  tools.push(defineTool({
    name: 'dsh_browser_task_start',
    description: 'Start a background browser worker cell and return immediately with a task_id. The worker uses a persistent host-side scripted-flow worker in an isolated retained session, so variables survive steering. It has no page/browser/window object; use the dsh_browser_code helper contract and write_artifact for deliverables. Use task_status to inspect streamed output, browser-call progress and the durable journal path, task_steer to queue follow-up cells, task_stop to cancel, and task_question/task_answer for explicit human-input gates.',
    parameters: { code: { type: 'string', required: true, description: 'Initial host-side JavaScript cell using the dsh_browser_code helper contract.' }, timeoutMs: { type: 'number', description: 'Optional cell soft deadline.' }, deliverables: { type: 'array', items: { type: 'string' }, description: 'Optional required relative artifact paths (max 20). Completion fails closed when any is missing; every terminal state writes a deliverables manifest with partial evidence.' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { taskId: { type: 'string', required: true }, status: { type: 'string', required: true }, revision: { type: 'number', required: true }, journalPath: { type: 'string', required: true }, journalDirectory: { type: 'string', required: true } } }, render: (_args, value) => [{ type: 'text', text: `browser task ${value.taskId} started\njournal: ${value.journalPath}` }] },
    timeoutMs, isConcurrencySafe: () => false,
    async execute(args, exec) {
      const id = `bt${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const owner = String((exec as { agent?: { id?: string } }).agent?.id ?? 'default')
      const journal = await openBrowserTaskJournal(scope.ctx, id, exec)
      const task: WorkerTask = { id, owner, workerKey: `${owner}:worker:${id}`, controller: new AbortController(), status: 'running', output: '', outputChars: 0, outputWasTruncated: false, activity: [], revision: 0, steers: 0, chain: Promise.resolve(), stopped: false, pendingCells: 0, ownerExec: exec as unknown as Record<string, unknown>, waiters: new Set(), journal, deliverables: deliverableList(args.deliverables), artifacts: new Map() }
      tasks.set(id, task); byWorkerKey.set(task.workerKey, task)
      journalEvent(task, 'start', { code: String(args.code ?? ''), timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : 0 })
      touch(task)
      enqueue(task, String(args.code ?? ''), typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined)
      return { taskId: id, status: 'running', revision: task.revision, journalPath: journal.path, journalDirectory: journal.directory }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_task_status', description: 'Read a background browser task status, revision, streamed output tail, durable journal path, browser-call activity, question and error. Pass waitMs to wait briefly for a new revision instead of blind polling.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Task id from dsh_browser_task_start.' },
      waitMs: { type: 'number', description: `Optional wait for a status/output/activity change in ms (max ${MAX_STATUS_WAIT_MS}).` },
      sinceRevision: { type: 'number', description: 'Return immediately if the task revision has already advanced beyond this value.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderRow as never }, timeoutMs: Math.max(timeoutMs, MAX_STATUS_WAIT_MS + 5_000), isConcurrencySafe: () => true,
    async execute(args, exec) {
      const task = find(String(args.taskId ?? ''), exec as never)
      const waitMs = Math.min(Math.max(Number(args.waitMs ?? 0) || 0, 0), MAX_STATUS_WAIT_MS)
      const since = typeof args.sinceRevision === 'number' ? args.sinceRevision : task.revision
      if (task.revision !== since || TERMINAL.has(task.status) || task.status === 'question') {
        await flushJournal(task)
        return publicRow(task)
      }
      await waitForChange(task, since, waitMs)
      await flushJournal(task)
      return publicRow(task)
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_task_steer', description: 'Queue a follow-up JavaScript cell on a running background browser worker. It runs after the current cell in the same persistent worker; use stop for immediate cancellation.',
    parameters: { taskId: { type: 'string', required: true, description: 'Task id.' }, code: { type: 'string', required: true, description: 'Follow-up cell.' }, timeoutMs: { type: 'number', description: 'Optional cell soft deadline.' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { taskId: { type: 'string', required: true }, status: { type: 'string', required: true }, steers: { type: 'number', required: true }, revision: { type: 'number', required: true } } }, render: (_args, value) => [{ type: 'text', text: `queued steer ${value.steers} for browser task ${value.taskId}` }] },
    timeoutMs, isConcurrencySafe: () => false,
    async execute(args, exec) { const task = find(String(args.taskId ?? ''), exec as never); if (task.stopped) throw new Error('browser task is stopped'); task.steers += 1; journalEvent(task, 'steer', { steer: task.steers, code: String(args.code ?? '') }); touch(task); enqueue(task, String(args.code ?? ''), typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined); return { taskId: task.id, status: 'queued', steers: task.steers, revision: task.revision } },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_task_stop', description: 'Cancel a background browser worker and prevent queued steers from running. Browser tabs are retained for inspection.',
    parameters: { taskId: { type: 'string', required: true, description: 'Task id.' }, reason: { type: 'string', description: 'Stop reason.' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderRow as never }, timeoutMs, isConcurrencySafe: () => false,
    async execute(args, exec) { const task = find(String(args.taskId ?? ''), exec as never); task.stopped = true; task.error = String(args.reason ?? 'browser task stopped'); journalEvent(task, 'stop', { reason: task.error }); task.controller.abort(new Error(task.error)); task.answerQuestion?.(''); setStatus(task, 'stopped'); touch(task); await writeDeliverableManifest(task, 'stopped').catch(() => {}); await flushJournal(task); return publicRow(task) },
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
      task.question = String(args.question ?? '')
      journalEvent(task, 'question', { question: task.question })
      setStatus(task, 'question')
      return { answer: await new Promise<string>((resolve, reject) => { task.answerQuestion = resolve; task.controller.signal.addEventListener('abort', () => reject(task.controller.signal.reason), { once: true }) }) }
    },
  }))
  tools.push(defineTool({
    name: 'dsh_browser_task_answer', description: 'Answer a background browser worker question exposed by task_status.',
    parameters: { taskId: { type: 'string', required: true, description: 'Task id.' }, answer: { type: 'string', required: true, description: 'Answer text.' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { taskId: { type: 'string', required: true }, status: { type: 'string', required: true }, revision: { type: 'number', required: true } } }, render: (_args, value) => [{ type: 'text', text: `answered browser task ${value.taskId}` }] },
    timeoutMs, isConcurrencySafe: () => false,
    async execute(args, exec) { const task = find(String(args.taskId ?? ''), exec as never); if (task.answerQuestion === undefined) throw new Error('browser task is not waiting for an answer'); task.answer = String(args.answer ?? ''); const resolve = task.answerQuestion; task.answerQuestion = undefined; task.question = undefined; journalEvent(task, 'answer', { answerChars: task.answer.length }); touch(task); setStatus(task, 'running'); resolve(task.answer); return { taskId: task.id, status: 'running', revision: task.revision } },
  }))
  scope.ctx.effect(() => () => { for (const task of tasks.values()) { task.stopped = true; task.controller.abort(new Error('browser plugin disposed')); touch(task) } })
  return tools
}
