import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { HistoryStore } from '../lib/browser-electron/history-store.js'
import { ReferenceStore } from '../lib/browser-reference/store.js'

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))

function runChild(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${stderr.slice(0, 500)}`)))
  })
}

test('independent processes serialize history and reference appends without losing entries', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-shared-store-lock-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const historyFile = join(directory, 'state', 'history.jsonl')
  const referenceFile = join(directory, 'state', 'references.jsonl')
  const historyModule = pathToFileURL(join(packageRoot, 'lib/browser-electron/history-store.js')).href
  const referenceModule = pathToFileURL(join(packageRoot, 'lib/browser-reference/store.js')).href
  const child = `
    import { HistoryStore } from ${JSON.stringify(historyModule)}
    import { ReferenceStore, manifestHashOf } from ${JSON.stringify(referenceModule)}
    const [historyFile, referenceFile, worker] = process.argv.slice(1)
    const history = new HistoryStore(historyFile)
    const references = new ReferenceStore(referenceFile)
    for (let index = 0; index < 4; index += 1) {
      history.append({ at: Date.now(), url: 'https://worker-' + worker + '-' + index + '.example/' })
      const draft = {
        version: 1,
        provider: 'dsh-browser',
        referenceId: 'worker-' + worker + '-' + index,
        owner: { sessionId: 'session-' + worker },
        provenance: { origin: 'agent-excerpt', entry: 'agent-tool' },
        source: { pageUrl: 'https://example.com/' + worker + '/' + index, capturedAt: new Date().toISOString(), carrier: 'bundled' },
        parts: [],
      }
      references.append({ ...draft, manifestHash: manifestHashOf(draft) })
    }
  `
  await Promise.all(Array.from({ length: 4 }, (_, worker) => runChild(child, [historyFile, referenceFile, String(worker)])))
  assert.equal(new HistoryStore(historyFile).list().length, 16)
  assert.equal(new ReferenceStore(referenceFile).count(), 16)
  assert.equal(existsSync(`${historyFile}.lock`), false)
  assert.equal(existsSync(`${referenceFile}.lock`), false)
})
