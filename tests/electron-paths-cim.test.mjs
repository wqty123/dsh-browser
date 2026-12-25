// #374: plain-Node Windows ancestry discovery used to spawn one PowerShell process per
// PID and per property (up to 12 per walk). The Windows path now reads one cached
// Win32_Process snapshot for the entire walk; Electron's in-process path is unchanged.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { internals } from '../lib/browser-electron/remote-host.js'

/** A minimal bare-Electron layout that isBareElectron accepts on every platform. */
function bareElectron(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-browser-cim-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'resources'), { recursive: true })
  writeFileSync(join(dir, 'resources', 'electron.asar'), 'x')
  const exe = join(dir, 'electron.exe')
  writeFileSync(exe, 'x')
  return exe
}

const cimRow = (pid, parentPid, executablePath) => ({
  ProcessId: pid,
  ParentProcessId: parentPid,
  Name: 'node.exe',
  ExecutablePath: executablePath,
  CommandLine: `test process ${pid}`,
})

test('bulk CIM snapshot normalizes PowerShell single-object and array JSON', () => {
  const single = internals.parseWindowsCimProcessSnapshot('\uFEFF' + JSON.stringify({
    ProcessId: 101, ParentProcessId: 1, Name: 'node.exe', ExecutablePath: 'C:\\node.exe', CommandLine: 'node x',
  }))
  assert.equal(single.size, 1)
  assert.deepEqual(single.get(101), {
    pid: 101, parentPid: undefined, name: 'node.exe', executablePath: 'C:\\node.exe', commandLine: 'node x',
  })

  const rows = internals.parseWindowsCimProcessSnapshot(JSON.stringify([
    { ProcessId: 0, ParentProcessId: 0, Name: 'System Idle Process', ExecutablePath: null, CommandLine: null },
    { ProcessId: 202, ParentProcessId: 101, Name: 'electron.exe', ExecutablePath: 'C:\\electron.exe', CommandLine: '"C:\\electron.exe" app' },
    { ProcessId: 303, ParentProcessId: 202, Name: 'conhost.exe', ExecutablePath: null, CommandLine: null },
  ]))
  assert.deepEqual([...rows.keys()], [0, 202, 303])
  assert.equal(rows.get(202)?.parentPid, 101)
  assert.equal(rows.get(202)?.executablePath, 'C:\\electron.exe')
  assert.equal(rows.get(303)?.executablePath, undefined)
  assert.equal(rows.get(303)?.parentPid, 202)

  assert.equal(internals.parseWindowsCimProcessSnapshot('').size, 0)
  assert.equal(internals.parseWindowsCimProcessSnapshot('  null  ').size, 0)
})

test('the Windows lookup is one bulk Win32_Process JSON query, not one query per PID', () => {
  const query = internals.WINDOWS_CIM_PROCESS_QUERY
  assert.match(query, /Get-CimInstance Win32_Process/)
  assert.doesNotMatch(query, /ProcessId\s*=/)
  assert.doesNotMatch(query, /-Filter/)
  assert.match(query, /ConvertTo-Json -Compress/)
  for (const field of ['ProcessId', 'ParentProcessId', 'Name', 'ExecutablePath', 'CommandLine']) {
    assert.match(query, new RegExp(`Select-Object[^;]*\\b${field}\\b`), `${field} is part of the bulk projection`)
  }
})

test('a multi-hop parent walk spawns PowerShell once per snapshot cache window', (t) => {
  const electron = bareElectron(t)
  let now = 1_000
  let spawns = 0
  const cache = internals.createWindowsCimProcessCache({
    now: () => now,
    ttlMs: 5_000,
    query: () => {
      spawns += 1
      return JSON.stringify([
        cimRow(503, 402, 'C:\\Windows\\System32\\node.exe'),
        cimRow(402, 301, 'C:\\Program Files\\nodejs\\node.exe'),
        cimRow(301, 200, electron),
      ])
    },
  })
  const reader = internals.windowsCimProcessAncestry(cache)
  assert.equal(internals.hostElectronViaProcessTree(reader, 503), electron)
  assert.equal(spawns, 1, 'the whole 3-hop walk shares one bulk query')
  assert.equal(internals.hostElectronViaProcessTree(reader, 503), electron)
  assert.equal(spawns, 1, 'another walk inside the TTL reuses the snapshot')

  now += 4_999
  assert.equal(internals.hostElectronViaProcessTree(reader, 503), electron)
  assert.equal(spawns, 1, 'still inside the cache window')
  now += 1
  assert.equal(internals.hostElectronViaProcessTree(reader, 503), electron)
  assert.equal(spawns, 2, 'the snapshot expires at the end of its TTL')
})

test('failed or malformed bulk CIM output degrades cleanly without per-hop retries', () => {
  const cases = [
    ['query throws', () => { throw new Error('powershell blocked') }],
    ['malformed JSON', () => '{not json'],
    ['empty output', () => ''],
    ['invalid row', () => JSON.stringify({ ProcessId: 'not-a-number', ParentProcessId: 1 })],
  ]
  for (const [label, response] of cases) {
    let now = 0
    let spawns = 0
    const cache = internals.createWindowsCimProcessCache({
      now: () => now,
      ttlMs: 5_000,
      query: () => { spawns += 1; return response() },
    })
    const reader = internals.windowsCimProcessAncestry(cache)
    assert.equal(internals.hostElectronViaProcessTree(reader, 503), undefined, label)
    assert.equal(spawns, 1, `${label}: one failed bulk read for the whole walk`)
    now += 1_000
    assert.equal(internals.hostElectronViaProcessTree(reader, 503), undefined, label)
    assert.equal(spawns, 1, `${label}: the failure stays cached inside the window`)
    now += 4_000
    assert.equal(internals.hostElectronViaProcessTree(reader, 503), undefined, label)
    assert.equal(spawns, 2, `${label}: expiry allows a clean retry`)
  }
})
