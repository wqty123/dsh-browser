import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runProcess } from '../lib/host/process-runner.js'

test('a helper process receives stdin and returns stdout', async () => {
  const output = await runProcess(process.execPath, [
    '-e',
    'let input = ""; process.stdin.on("data", chunk => input += chunk); process.stdin.on("end", () => process.stdout.write(String(input.length)))',
  ], Buffer.from('abc'))
  assert.equal(output.toString('utf8'), '3')
})

test('an early-closed stdin pipe is reported through the process result rather than as an unhandled EPIPE', async () => {
  const input = Buffer.alloc(1024 * 1024, 'x')
  await assert.rejects(
    runProcess(process.execPath, ['-e', 'process.exit(1)'], input, { label: 'fixture-child' }),
    error => error.code !== 'EPIPE' && /fixture-child exited with 1/u.test(error.message),
  )
})
