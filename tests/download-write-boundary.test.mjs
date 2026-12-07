import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { downloadEvidence, downloadProvenance } from '../lib/browser-electron/provider-media.js'
import { tabIn } from './canonical-fixtures.mjs'

const source = fs.readFileSync(new URL('../lib/browser-electron/host-main.js', import.meta.url), 'utf8')
const begin = source.indexOf('async function handle(')
const end = source.indexOf('\n}', begin) + 2
assert.ok(begin >= 0 && end > begin)
const helperUrl = new URL('../lib/browser-electron/file-write.js', import.meta.url)
const helpers = fs.existsSync(helperUrl) ? await import(helperUrl.href) : {}
const downloadHelpers = await import(new URL('../lib/browser-electron/page-download.js', import.meta.url).href)
const systemDownload = await import(new URL('../lib/browser-electron/system-browser-download.js', import.meta.url).href)

async function withDownload(run, duringFetch = () => {}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'dsh-download-boundary-'))
  const directory = path.join(root, 'Downloads')
  fs.mkdirSync(directory)
  let response
  const payload = Buffer.from('downloaded bytes')
  const commands = []
  const evaluations = []
  let interfered = false
  const debuggerHost = {
    async sendCommand(method, params = {}) {
      commands.push({ method, params })
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'frame-main', loaderId: 'document-main', url: 'https://example.com/' } } }
      }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 }
      if (method !== 'Runtime.evaluate') return {}
      evaluations.push(params)
      const expression = String(params.expression ?? '')
      if (expression.includes('new AbortController')) {
        const jobId = /"([0-9a-f-]{36})"/u.exec(expression)?.[1]
        return { result: { value: jobId } }
      }
      if (expression.includes('return { status: job.status')) {
        return { result: { value: {
          status: 'ready',
          size: payload.length,
          error: '',
          responseUrl: 'https://cdn.example.com/final',
          httpStatus: 200,
          redirected: true,
          serviceWorkerControlled: false,
        } } }
      }
      if (expression.includes('job.blob.slice')) {
        if (!interfered) {
          interfered = true
          duringFetch(directory)
        }
        return { result: { value: payload.toString('base64') } }
      }
      return { result: { value: true } }
    },
  }
  const handle = vm.runInNewContext(source.slice(begin, end) + ';handle', {
    ...fs, ...path, ...helpers, ...downloadHelpers, ...systemDownload, Buffer, JSON, Number, String, Array, Error, Set, Map, process,
    AbortController, setTimeout, clearTimeout,
    COMMAND_TIMEOUT_MS: 20000,
    withTimeout: promise => promise,
    windowOfView: () => ({ views: new Map([['v', {
      webContentsView: { webContents: {
        debugger: debuggerHost,
        session: { marker: 'guest-session' },
      } },
    }]]) }),
    reply: (_id, value) => { response = value },
  })
  const host = {
    createView() { return {
      id: 'v', sendCommand: async () => ({}),
      async download(url, savePath) {
        await handle('download', { id: 1, viewId: 'v', url, savePath })
        if (!response?.ok) throw new Error(response?.err)
        return response.result.transfer
      },
    } },
    destroyView() {},
  }
  const provider = new ElectronBrowserProvider(host, { downloadDir: directory, })
  const session = await provider.open('audit-download')
  try { await run({ root, directory, provider, session, commands, evaluations }) }
  finally {
    await provider.close(session)
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('page download validation bounds page-reported size and chunk bytes', () => {
  const max = downloadHelpers.MAX_DOWNLOAD_BYTES
  assert.equal(downloadHelpers.pageDownloadSize({ status: 'ready', size: 0, error: '' }), 0)
  assert.throws(() => downloadHelpers.pageDownloadSize({ status: 'ready', size: max + 1, error: '' }), /invalid size/)
  assert.throws(() => downloadHelpers.pageDownloadSize({ status: 'ready', size: 1.5, error: '' }), /invalid size/)
  const encoded = Buffer.from('abc').toString('base64')
  assert.deepEqual(downloadHelpers.pageDownloadChunkBytes({ result: { value: encoded } }, 3), Buffer.from('abc'))
  assert.throws(() => downloadHelpers.pageDownloadChunkBytes({ result: { value: encoded } }, 2), /oversized chunk|length mismatch/)
  assert.throws(() => downloadHelpers.pageDownloadChunkBytes({ result: { value: Buffer.from('abcd').toString('base64') } }, 3), /oversized chunk|length mismatch/)
})

test('download leaves an existing .part hard link and its outside target untouched', async () => {
  await withDownload(async ({ root, directory, provider, session, commands, evaluations }) => {
    const outside = path.join(root, 'important.txt')
    const target = path.join(directory, 'report.txt')
    fs.writeFileSync(outside, 'keep outside data')
    fs.linkSync(outside, target + '.part')
    const downloaded = await provider.download(session, { url: 'https://example.com/file', savePath: target })
    const bytes = Buffer.from('downloaded bytes')
    assert.equal(downloaded.bytes, bytes.length)
    assert.equal(downloaded.sha256, createHash('sha256').update(bytes).digest('hex'))
    assert.deepEqual(downloaded.provenance, {
      mechanism: 'isolated-browser-context',
      finalOrigin: 'https://cdn.example.com',
      status: 200,
      redirected: true,
      networkVerified: true,
    })
    assert.equal(commands.filter(command => command.method === 'Page.createIsolatedWorld').length, 1)
    assert.ok(evaluations.length >= 4, 'start, status, chunk and discard evaluations all ran')
    assert.ok(evaluations.every(params => params.contextId === 77), 'every download evaluation stays in the isolated context')
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep outside data')
    assert.equal(fs.readFileSync(target + '.part', 'utf8'), 'keep outside data')
    assert.equal(fs.readFileSync(target, 'utf8'), 'downloaded bytes')
  })
})


test('download provenance binds network bytes to the artifact and refuses a mismatch', () => {
  const bytes = Buffer.from('abc')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const transfer = {
    mechanism: 'isolated-browser-context',
    finalOrigin: 'https://example.com',
    status: 200,
    redirected: true,
    bytes: bytes.length,
    sha256,
  }
  assert.deepEqual(downloadProvenance(transfer, { bytes: bytes.length, sha256 }), {
    mechanism: 'isolated-browser-context',
    finalOrigin: 'https://example.com',
    status: 200,
    redirected: true,
    networkVerified: true,
  })
  assert.throws(
    () => downloadProvenance({ ...transfer, bytes: bytes.length + 1 }, { bytes: bytes.length, sha256 }),
    /do not match/,
  )
  assert.equal(downloadProvenance({ ...transfer, finalOrigin: 'file:///tmp/x' }, { bytes: bytes.length, sha256 }), undefined)
})

test('download evidence honors cancellation instead of reporting a cancelled completion', async () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'dsh-download-evidence-'))
  const target = path.join(root, 'file.bin')
  fs.writeFileSync(target, Buffer.alloc(1024, 7))
  try {
    const controller = new AbortController()
    controller.abort(new Error('turn stopped'))
    await assert.rejects(downloadEvidence(target, controller.signal), /turn stopped/)
    const completed = await downloadEvidence(target)
    assert.equal(completed.bytes, 1024)
    assert.equal(completed.sha256, createHash('sha256').update(Buffer.alloc(1024, 7)).digest('hex'))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('download refuses a final file created while the network request was pending', async () => {
  await withDownload(async ({ directory, provider, session }) => {
    const target = path.join(directory, 'report.txt')
    await assert.rejects(() => provider.download(session, { url: 'https://example.com/file', savePath: target }))
    assert.equal(fs.readFileSync(target, 'utf8'), 'created by another writer')
    assert.deepEqual(fs.readdirSync(directory), ['report.txt'], 'failed commit cleans its temporary file')
  }, directory => fs.writeFileSync(path.join(directory, 'report.txt'), 'created by another writer'))
})

test('provider passes the calling task to carrier page listing and closing', async () => {
  const calls = []
  const provider = new ElectronBrowserProvider({
    createView: () => ({ id: 'v', sendCommand: async () => ({}) }),
    destroyView() {},
    async listPages(owner) { calls.push(['list', owner]); return [{ id: tabIn(owner, 'page:extra'), url: 'https://example.com/' }] },
    async closePage(id, owner) { calls.push(['close', id, owner]) },
  }, {})
  const session = await provider.open('session-audit')
  try {
    await provider.listTabs(session)
    await provider.closeTab(session, tabIn(session, 'page:extra'))
    assert.deepEqual(calls, [['list', session], ['close', tabIn(session, 'page:extra'), session]])
    await assert.rejects(provider.closeTab('unknown', 'page:extra'), /session "unknown" is not open/)
    assert.equal(calls.length, 2, 'an invalid session cannot close a carrier page')
  } finally { await provider.close(session) }
})
