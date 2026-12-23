import { AUTH_TIMEOUT_MS, HOST_OPERATION_TIMEOUT_MS, KEEPALIVE_INTERVAL_MS, MAX_IN_FLIGHT, MAX_ID_LENGTH, MAX_PEERS, NATIVE_FILES } from '../browser-extension/constants.mjs'
import { createServer } from 'node:net'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, readFileSync, statSync, writeFileSync, renameSync, openSync, closeSync, unlinkSync, watch } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { decoder, send, chunkMessage, Reassembler } from './protocol.mjs'
import { proof } from './client.mjs'
import { EXTENSION_ID } from './identity.mjs'

export function saveConfiguration(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try { writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); renameSync(temporary, path) }
  finally { try { unlinkSync(temporary) } catch {} }
}

const PAIR_LOCK_STALE_MS = 30_000

/**
 * Strip a leading UTF-8 BOM from a Windows native-messaging stdin stream.
 *
 * Windows launchers can prepend EF BB BF before the first frame. The protocol reads a
 * 4-byte little-endian length header, so leaving the BOM in place turns the header into
 * 0xBFBBEF and makes the decoder fail closed. The filter buffers at most the first three
 * bytes, handles a BOM split across reads, and is a pass-through everywhere else.
 */
export function createLeadingBomFilter(platform = process.platform) {
  let pending = platform === 'win32' ? Buffer.alloc(0) : undefined
  return {
    push(chunk) {
      if (pending === undefined) return chunk
      pending = Buffer.concat([pending, chunk])
      if (pending.length < 3) return Buffer.alloc(0)
      const body = pending.readUIntLE(0, 3) === 0xbfbbef ? pending.subarray(3) : pending
      pending = undefined
      return body
    },
    flush() {
      if (pending === undefined || pending.length === 0) return Buffer.alloc(0)
      const body = pending
      pending = undefined
      return body
    },
  }
}

const equal = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = Buffer.from(a, 'utf8'), right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

export function pair(path, token, installId) {
  if (typeof token !== 'string' || token.length > MAX_ID_LENGTH || !/^[a-f0-9-]{36}$/.test(installId ?? '')) throw Error('invalid pairing request')
  const lock = join(dirname(path), 'pair.lock')
  let fd
  try {
    fd = openSync(lock, 'wx', 0o600)
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    let stale = false
    try { stale = Date.now() - statSync(lock).mtimeMs > PAIR_LOCK_STALE_MS } catch {}
    if (!stale) throw error
    try { unlinkSync(lock) } catch {}
    fd = openSync(lock, 'wx', 0o600)
  }
  try {
    const config = JSON.parse(readFileSync(path, 'utf8'))
    const digest = createHash('sha256').update(token).digest('hex')
    if (!config.pairExpires || Date.now() > config.pairExpires || !equal(digest, config.pairDigest)) throw Error('pair token is invalid, expired or already used')
    delete config.pairDigest; delete config.pairExpires
    config.installId = installId
    saveConfiguration(path, config)
    return config
  } finally { closeSync(fd); unlinkSync(lock) }
}

export async function serve({ input, output, configPath, origin, keepaliveIntervalMs = KEEPALIVE_INTERVAL_MS }) {
  let config = JSON.parse(readFileSync(configPath, 'utf8'))
  if (config.disabled || !/^chrome-extension:\/\/[a-p]{32}\/$/.test(origin ?? '') || origin !== `chrome-extension://${config.extensionId}/`
    || !/^[a-f0-9]{64}$/.test(config.secret ?? '') || !['edge', 'chrome'].includes(config.browser)) throw Error('native origin is not allowed')
  let installId, server, controller, endpoint, watcher, stopped = false
  const epoch = randomUUID(), pending = new Map(), peers = new Set(), chunks = new Reassembler()
  const post = value => send(output, value)
  const forward = value => { if (controller) for (const part of chunkMessage(value)) send(controller, part) }
  const status = (state, detail) => post({ type: 'status', state, detail })
  // Incoming port messages reset the extension worker's ~30 s idle timer; an open
  // native port alone does not keep an MV3 worker alive, so without pings the
  // worker suspends, the port drops, and the bridge is unreachable until the
  // extension's reconnect alarm fires. The worker ignores unknown types.
  const keepalive = setInterval(() => { try { post({ type: 'ping' }) } catch {} }, keepaliveIntervalMs)
  keepalive.unref()
  const release = () => {
    for (const id of pending.keys()) chunks.forget(id)
    for (const timer of pending.values()) clearTimeout(timer)
    pending.clear()
    try { post({ type: 'release' }) } catch {}
  }
  const stop = () => {
    if (stopped) return
    stopped = true
    watcher?.close()
    clearInterval(keepalive)
    release()
    for (const socket of peers) socket.destroy()
    server?.close()
    try {
      const descriptor = JSON.parse(readFileSync(join(dirname(configPath), NATIVE_FILES.relay), 'utf8'))
      if (descriptor.epoch === epoch) unlinkSync(join(dirname(configPath), NATIVE_FILES.relay))
    } catch {}
    if (process.platform !== 'win32' && endpoint) { try { unlinkSync(endpoint) } catch {} }
    input.destroy(); output.end()
  }
  watcher = watch(dirname(configPath), { persistent: false }, (_event, file) => {
    if (String(file) !== NATIVE_FILES.config) return
    try {
      const current = JSON.parse(readFileSync(configPath, 'utf8'))
      if (current.disabled || current.secret !== config.secret || current.installId !== config.installId) stop()
    } catch { stop() }
  })
  async function listen() {
    if (server || stopped) return
    endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\dsh-browser-${epoch}` : join(dirname(configPath), `relay-${epoch.slice(0, 8)}.sock`)
    if (process.platform !== 'win32' && Buffer.byteLength(endpoint) > 100) throw Error('native-host directory is too long for a local socket')
    server = createServer(socket => {
      if (peers.size >= MAX_PEERS) { socket.destroy(); return }
      peers.add(socket)
      const nonce = randomBytes(32).toString('hex')
      let authenticated = false
      const timer = setTimeout(() => socket.destroy(), AUTH_TIMEOUT_MS)
      send(socket, { type: 'challenge', nonce, epoch, proof: proof(config.secret, nonce, epoch, `${config.installId}:server`) })
      const frames = decoder(message => {
        if (!authenticated) {
          if (message.type !== 'auth' || controller || !equal(message.proof, proof(config.secret, nonce, epoch, config.installId))) { socket.destroy(); return }
          authenticated = true; clearTimeout(timer); controller = socket
          send(socket, { type: 'ready', epoch, installId: config.installId, browser: config.browser })
          return
        }
        if (message.type !== 'request' || typeof message.id !== 'string' || message.id.length > MAX_ID_LENGTH || pending.has(message.id)
          || pending.size >= MAX_IN_FLIGHT || !message.operation || typeof message.operation !== 'object') { socket.destroy(); return }
        const timeout = setTimeout(() => {
          pending.delete(message.id); chunks.forget(message.id)
          try { forward({ type: 'result', id: message.id, error: 'extension operation timed out; not replayed' }) } catch { socket.destroy() }
        }, HOST_OPERATION_TIMEOUT_MS)
        pending.set(message.id, timeout)
        post(message)
      }, () => socket.destroy())
      socket.on('data', value => frames.push(value))
      socket.on('error', () => socket.destroy())
      socket.on('close', () => {
        clearTimeout(timer); peers.delete(socket)
        if (controller === socket) { controller = undefined; release() }
      })
    })
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve) })
    if (process.platform !== 'win32') { try { chmodSync(endpoint, 0o600) } catch {} }
    if (stopped) { stop(); return }
    saveConfiguration(join(dirname(configPath), NATIVE_FILES.relay), { endpoint, epoch })
    status('connected', `Connected ${config.browser}: ${config.label}`)
  }
  const frames = decoder(part => {
    void (async () => {
      if (part.type === 'hello') {
        if (installId || part.browser !== config.browser || !/^[a-f0-9-]{36}$/.test(part.installId ?? '')) throw Error('invalid extension identity')
        installId = part.installId
        if (config.extensionId === EXTENSION_ID) { await listen(); return }
        if (config.installId && config.installId !== installId) { status('not-paired', 'A different browser profile is paired. Re-pair explicitly to replace it.'); return }
        if (config.installId) await listen()
        else status('not-paired', 'Enter the one-time token in extension options.')
      } else if (part.type === 'pair') {
        try {
          if (!installId || server) throw Error('pairing is not available')
          config = pair(configPath, part.token, installId)
          await listen()
          post({ type: 'paired', id: part.id, ok: true })
        } catch { post({ type: 'paired', id: part.id, ok: false, error: 'Pairing refused: token expired/used, wrong profile, or host unavailable.' }) }
      } else if (part.type === 'event') {
        if (server && controller) send(controller, part)
      } else {
        if (!server || typeof part.id !== 'string' || !pending.has(part.id)) return
        const message = chunks.accept(part)
        if (!message) return
        if (message.type !== 'result') throw Error('invalid extension response')
        clearTimeout(pending.get(message.id)); pending.delete(message.id)
        forward(message)
      }
    })().catch(stop)
  }, stop)
  const bomFilter = createLeadingBomFilter(process.platform)
  input.on('data', value => {
    const filtered = bomFilter.push(value)
    if (filtered.length > 0) frames.push(filtered)
  })
  input.on('end', () => {
    const tail = bomFilter.flush()
    if (tail.length > 0) frames.push(tail)
    frames.end(); stop()
  })
  input.on('error', stop); output.on('error', stop)
  return { stop }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const at = process.argv.indexOf('--config')
  try {
    if (at < 0 || !process.argv[at + 1]) throw Error('missing native configuration')
    await serve({ input: process.stdin, output: process.stdout, configPath: process.argv[at + 1], origin: process.argv[at + 2] })
  } catch { process.exitCode = 1; process.stdin.destroy() }
}
