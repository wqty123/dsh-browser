/**
 * Durable evidence for background browser workers.
 *
 * The in-memory status row is only a projection for the controlling agent. This append-only
 * journal is the evidence authority: output and activity survive tail truncation and can be
 * inspected with ordinary host file tools after the worker finishes.
 */
import { appendFile, mkdir, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

const JOURNAL_MAX_BYTES = 8 * 1024 * 1024
const JOURNAL_OUTPUT_EVENT_CHARS = 262_000

export type JournalWrite = 'written' | 'truncated' | 'already-truncated'

export interface BrowserTaskJournal {
  readonly path: string
  readonly directory: string
  readonly truncated: boolean
  readonly error?: string
  record(revision: number, type: string, payload?: Record<string, unknown>): JournalWrite
  flush(): Promise<void>
}

class FileTaskJournal implements BrowserTaskJournal {
  readonly path: string
  readonly directory: string
  private queue: Promise<void> = Promise.resolve()
  private bytes = 0
  private truncatedValue = false
  private errorValue: string | undefined

  constructor(path: string, directory: string) {
    this.path = path
    this.directory = directory
  }

  get truncated(): boolean { return this.truncatedValue }
  get error(): string | undefined { return this.errorValue }

  private enqueue(line: string): void {
    this.bytes += Buffer.byteLength(line)
    this.queue = this.queue
      .then(() => appendFile(this.path, line, 'utf8'))
      .catch(error => { this.errorValue = error instanceof Error ? error.message : String(error) })
  }

  record(revision: number, type: string, payload: Record<string, unknown> = {}): JournalWrite {
    if (this.truncatedValue) return 'already-truncated'
    const eventPayload = { ...payload }
    if (type === 'output' && typeof eventPayload.text === 'string' && eventPayload.text.length > JOURNAL_OUTPUT_EVENT_CHARS) {
      eventPayload.text = `${eventPayload.text.slice(0, JOURNAL_OUTPUT_EVENT_CHARS)}\n[journal output event truncated at ${JOURNAL_OUTPUT_EVENT_CHARS} chars]`
      eventPayload.eventTruncated = true
    }
    const line = `${JSON.stringify({ at: new Date().toISOString(), revision, type, ...eventPayload })}\n`
    if (this.bytes + Buffer.byteLength(line) > JOURNAL_MAX_BYTES) {
      this.truncatedValue = true
      this.enqueue(`${JSON.stringify({ at: new Date().toISOString(), revision, type: 'journal-truncated', maxBytes: JOURNAL_MAX_BYTES })}\n`)
      return 'truncated'
    }
    this.enqueue(line)
    return 'written'
  }

  async flush(): Promise<void> {
    await this.queue
  }
}

async function workspaceFor(hostCtx: unknown, exec: unknown): Promise<string> {
  const agent = (exec as { agent?: { id?: string; ctx?: { get?: (name: string) => unknown }; session?: { header?: { cwd?: string } } } }).agent
  const directory = (agent?.ctx?.get?.('workingDirectory') ?? (hostCtx as { get?: (name: string) => unknown }).get?.('workingDirectory')) as { ensure(agent: unknown, signal?: AbortSignal): Promise<string> } | undefined
  const signal = (exec as { signal?: AbortSignal }).signal
  const workspacePath = directory !== undefined && agent !== undefined ? await directory.ensure(agent, signal) : agent?.session?.header?.cwd ?? process.cwd()
  if (!isAbsolute(workspacePath)) throw new Error('browser task journal: the task workspace must be absolute')
  return realpath(workspacePath)
}

function assertInside(workspace: string, path: string): void {
  const offset = relative(workspace, path)
  if (offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset)) throw new Error('browser task journal: refusing to write outside the task workspace')
}

/** Open a fresh per-task journal inside the task workspace, never outside it. */
export async function openBrowserTaskJournal(hostCtx: unknown, id: string, exec: unknown): Promise<BrowserTaskJournal> {
  const workspace = await workspaceFor(hostCtx, exec)
  const root = join(workspace, '.dsh-browser', 'tasks')
  await mkdir(root, { recursive: true })
  const resolvedRoot = await realpath(root)
  assertInside(workspace, resolvedRoot)
  await mkdir(join(resolvedRoot, id))
  const directory = await realpath(join(resolvedRoot, id))
  assertInside(workspace, directory)
  const path = join(directory, 'journal.jsonl')
  await writeFile(path, '', { flag: 'wx' })
  return new FileTaskJournal(path, directory)
}
