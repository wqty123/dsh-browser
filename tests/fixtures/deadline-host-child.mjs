// Fake Web Electron host child modelling the standalone host's CDP timeout contract:
// a caller deadline must arrive in the RPC payload; without one the host falls back to
// its old fixed timeout, while Runtime.terminateExecution bypasses the hung command and
// lets the provider's quarantine probe answer again.
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'

const portArg = process.argv.indexOf('--rpc-port')
const port = Number(process.argv[portArg + 1])
const token = process.env.DSH_BROWSER_RPC_TOKEN ?? ''
const socket = createConnection({ host: '127.0.0.1', port })
socket.setEncoding('utf8')
socket.write(JSON.stringify({ id: 0, op: 'hello', token }) + '\n')

let hungId = null
let hungTimer = null
let terminated = false

function reply(id, payload) { socket.write(JSON.stringify({ id, ...payload }) + '\n') }

const input = createInterface({ input: socket })
input.on('line', line => {
  const text = line.trim()
  if (text === '') return
  let msg
  try { msg = JSON.parse(text) } catch { return }
  if (typeof msg.id !== 'number' || typeof msg.op !== 'string') return
  if (msg.op !== 'command') { reply(msg.id, { ok: true }); return }
  if (msg.method === 'Runtime.terminateExecution') {
    terminated = true
    // A real termination interrupts the active evaluation. Per the recovery contract it
    // is handled without waiting for that evaluation (the host queue bypass).
    reply(msg.id, { ok: true, result: {} })
    if (hungId !== null) {
      clearTimeout(hungTimer)
      reply(hungId, { ok: false, err: 'Execution was terminated' })
      hungId = null
    }
    return
  }
  const expression = String(msg.params?.expression ?? '')
  if (msg.method === 'Runtime.evaluate' && expression.includes('__DSH_TEST_HANG__')) {
    const deadline = typeof msg.deadline === 'number' && Number.isFinite(msg.deadline) ? msg.deadline : null
    const timeoutMs = deadline === null ? 20 : Math.max(1, deadline - Date.now() + 1000)
    hungId = msg.id
    hungTimer = setTimeout(() => {
      if (hungId !== msg.id) return
      hungId = null
      reply(msg.id, { ok: false, err: deadline === null ? 'CDP Runtime.evaluate timed out after 20000ms' : 'test host deadline expired' })
    }, timeoutMs)
    hungTimer.unref()
    return
  }
  if (msg.method === 'Runtime.evaluate') {
    const value = expression.includes('__DSH_TEST_RECOVERED__')
      ? (terminated ? 'recovered-after-terminate' : 'recovered-without-terminate')
      : 'ok'
    reply(msg.id, { ok: true, result: { result: { type: 'string', value }, deadline: msg.deadline ?? null } })
    return
  }
  if (msg.method === 'Page.getFrameTree') {
    reply(msg.id, { ok: true, result: { frame: { id: 'frame', loaderId: 'loader', url: 'http://127.0.0.1/' } } })
    return
  }
  reply(msg.id, { ok: true, result: { deadline: msg.deadline ?? null, method: msg.method } })
})
socket.on('close', () => process.exit(0))
socket.on('error', () => {})
