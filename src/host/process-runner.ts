/** Run a short-lived helper process while treating an early-closed stdin pipe as process evidence. */
import { spawn } from 'node:child_process'

export interface ProcessRunnerOptions {
  readonly windowsHide?: boolean
  readonly label?: string
  readonly stderrLimit?: number
}

export function runProcess(command: string, args: readonly string[], input: Buffer, options: ProcessRunnerOptions = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: options.windowsHide === true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let inputError: Error | undefined
    child.stdout.on('data', chunk => stdout.push(Buffer.from(chunk)))
    child.stderr.on('data', chunk => stderr.push(Buffer.from(chunk)))
    child.stdin.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') inputError ??= error
    })
    child.on('error', reject)
    child.on('close', code => {
      if (inputError !== undefined) {
        reject(inputError)
        return
      }
      if (code === 0) {
        resolve(Buffer.concat(stdout))
        return
      }
      const detail = Buffer.concat(stderr).toString('utf8').slice(0, options.stderrLimit ?? 200)
      reject(new Error(`${options.label ?? command} exited with ${code}: ${detail}`))
    })
    child.stdin.end(input)
  })
}
