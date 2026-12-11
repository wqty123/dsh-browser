/** Bounded regular-expression evaluation for user-supplied diagnostic filters. */
import { Worker } from 'node:worker_threads'

const WORKER_SOURCE = `
  const { parentPort, workerData } = require('worker_threads')
  try {
    const matcher = new RegExp(workerData.pattern, 'i')
    parentPort.postMessage({ matches: workerData.values.map(value => matcher.test(value)) })
  } catch (error) {
    parentPort.postMessage({ error: error && error.message ? error.message : String(error) })
  }
`

/** Match values in a worker so a pathological pattern cannot monopolize the plugin event loop. */
export async function regexMatchesBounded(pattern: string, values: readonly string[], timeoutMs = 250): Promise<boolean[]> {
  return await new Promise<boolean[]>((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, { eval: true, execArgv: [], workerData: { pattern, values: [...values] } })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      void worker.terminate()
      reject(new Error('pattern evaluation timed out; use a simpler regex or a substring filter'))
    }, timeoutMs)
    worker.once('message', message => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      const out = message as { matches?: boolean[]; error?: string }
      if (Array.isArray(out.matches)) resolve(out.matches)
      else reject(new Error(out.error ?? 'invalid regex'))
    })
    worker.once('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    worker.once('exit', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`regex worker exited unexpectedly (code ${code})`))
    })
  })
}
