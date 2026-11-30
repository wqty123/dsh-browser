/**
 * Maintenance orchestration: one plan/result flow for Desktop bridge, Tauri host patch and Web
 * client patch, refusing third-party shells without a single write.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { Readable } from 'node:stream'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAINTENANCE_STAGES, hostPatchAdapters, planMaintenance, runMaintenancePlan } from '../src/browser-electron/maintenance-orchestrator.ts'
import { createHostPatchMaintenance } from '../src/browser-electron/host-patch-maintenance.ts'
import { classifyDesktopShell } from '../src/browser-electron/desktop-shell.ts'
import { readDesktopIdentity } from '../src/browser-electron/desktop-identity.ts'
import { hostProfile } from '../src/compat/host-profile.ts'
import * as patcher from '../dsh-host-patch/apply.mjs'
import { hostPatchFixture } from './helpers/host-patch-fixture.mjs'

const sidebar = '@deepseek-ai/dsh-client-ui-sidebar-right'
const before = hostPatchFixture('client', 'before')

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'maintenance-orchestrator-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function desktop(base, dir, name, entry) {
  const app = join(base, dir, 'resources', 'app')
  mkdirSync(join(app, ...entry.split('/').slice(0, -1)), { recursive: true })
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name, version: '0.0.0-fixture' }))
  writeFileSync(join(app, ...entry.split('/')), 'console.log(1)\n')
  return join(base, dir)
}

/** Every path with its bytes and mode, so any create, delete or rewrite shows up. */
function tree(root) {
  const out = {}
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { out[path] = 'dir'; walk(path) }
      else out[path] = `${statSync(path).mode}:${readFileSync(path, 'base64')}`
    }
  }
  walk(root)
  return out
}

function webPackage(root) {
  const pkg = join(root, 'node_modules', sidebar)
  mkdirSync(join(pkg, 'lib'), { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: sidebar, version: '0.2.2-rc.3' }))
  writeFileSync(join(pkg, 'lib', 'client.js'), before)
  return { pkg, file: join(pkg, 'lib', 'client.js') }
}

function recorder() {
  const calls = []
  const adapters = {
    precheck: () => { calls.push('precheck'); return { ok: true } },
    backup: () => { calls.push('backup'); return { ok: true } },
    apply: () => { calls.push('apply'); return { status: 'applied' } },
    verify: () => { calls.push('verify'); return { ok: true } },
    restore: () => { calls.push('restore'); return { ok: true } },
  }
  return { calls, adapters }
}

async function post(handler, action) {
  const req = Readable.from([JSON.stringify({ action })])
  req.method = 'POST'
  req.headers = { host: '127.0.0.1:3456', origin: 'http://127.0.0.1:3456' }
  req.socket = { remoteAddress: '127.0.0.1' }
  const res = Object.assign(new EventEmitter(), { setHeader() {}, writeHead(code) { this.statusCode = code }, end(body) { this.body = JSON.parse(body) } })
  await handler(req, res)
  return res
}

test('a third-party shell fixture is refused for every intent and performs no writes', async t => {
  const base = temporary(t)
  const root = desktop(base, 'DSH Desktop', 'dsh-desktop', 'out/main/index.js')
  const snapshot = tree(base)
  const shell = classifyDesktopShell(root, readDesktopIdentity(root), { platform: 'win32' })
  assert.equal(shell.kind, 'third-party-shell')
  const host = hostProfile({ shell, platform: 'win32' })
  for (const intent of ['install', 'remove']) {
    const decision = planMaintenance(host, intent)
    assert.equal(decision.status, 'refused')
    assert.equal(decision.reasonCode, 'maintenance-third-party-refused')
    assert.deepEqual(decision.steps, [])
    assert.deepEqual(decision.entryPoints, [])
    const { calls, adapters } = recorder()
    const run = await runMaintenancePlan(decision, adapters)
    assert.equal(run.ok, false)
    assert.deepEqual(run.stages, [])
    assert.deepEqual(calls, [], 'a refused decision never reaches an owner')
  }
  // Even a malformed profile that claims patching is allowed stays refused.
  const forged = { ...host, patch: { allowed: true, surface: 'desktop-bridge', reasonCode: 'forged' } }
  assert.equal(planMaintenance(forged, 'install').status, 'refused')
  assert.deepEqual(tree(base), snapshot)
})

test('the host patch entry point refuses a third-party profile before any write', async t => {
  const root = temporary(t)
  const { file } = webPackage(root)
  const shellRoot = desktop(root, 'DSH Desktop', 'dsh-desktop', 'out/main/index.js')
  const host = hostProfile({ shell: classifyDesktopShell(shellRoot, readDesktopIdentity(shellRoot)) })
  const snapshot = tree(root)
  let consulted = 0
  const handler = createHostPatchMaintenance({ modules: () => ({ clientPath: () => file }), desktop: () => false,
    host: () => { consulted += 1; return host } })
  const response = await post(handler, 'install')
  assert.equal(response.statusCode, 409)
  assert.equal(response.body.ok, false)
  assert.equal(response.body.error, 'maintenance-third-party-refused')
  assert.equal(response.body.maintenance.status, 'refused')
  assert.equal(consulted, 1)
  assert.deepEqual(tree(root), snapshot)
})

test('official plans order precheck, backup, apply, verify and restore and name existing owners', async () => {
  const profiles = {
    'desktop-bridge': { schema: 'dsh.browser.compat/v1', kind: 'official-supported', os: 'win32', evidence: [], patch: { allowed: true, surface: 'desktop-bridge', reasonCode: 'host-official-supported' } },
    'tauri-host': { schema: 'dsh.browser.compat/v1', kind: 'tauri', os: 'darwin', evidence: [], patch: { allowed: true, surface: 'tauri-host', reasonCode: 'host-tauri-patchable' } },
    'web-client': hostProfile({ web: true, platform: 'linux' }),
  }
  const modules = {
    'dsh-host-patch/apply.mjs': patcher,
    'host-patch-maintenance': await import('../src/browser-electron/host-patch-maintenance.ts'),
    'bridge-maintenance': await import('../src/browser-electron/bridge-maintenance.ts'),
    'maintenance-broker': await import('../src/browser-electron/maintenance-broker.ts'),
    'bridge-install': await import('../src/browser-electron/bridge-install.ts'),
    'desktop-identity': await import('../src/browser-electron/desktop-identity.ts'),
  }
  for (const [surface, host] of Object.entries(profiles)) {
    for (const intent of ['install', 'remove']) {
      const decision = planMaintenance(host, intent)
      assert.equal(decision.status, 'planned', `${surface} ${intent}`)
      assert.equal(decision.surface, surface)
      assert.deepEqual(decision.steps.map(entry => entry.stage), [...MAINTENANCE_STAGES])
      assert.deepEqual(decision.steps.map(entry => entry.when), ['always', 'always', 'always', 'always', 'on-failure'])
      assert.deepEqual(decision.steps.map(entry => entry.writes), [false, true, true, false, true])
      assert.ok(decision.entryPoints.length > 0)
      for (const owner of decision.steps.flatMap(entry => entry.owners)) {
        const match = /^([\w/.-]+)#(\w+)$/.exec(owner)
        if (match === null || modules[match[1]] === undefined || match[2] === 'transactional') continue
        assert.equal(typeof modules[match[1]][match[2]], 'function', `${owner} is an existing export`)
      }
    }
  }
  assert.equal(planMaintenance(profiles['desktop-bridge'], 'remove').action, 'uninstall')
  assert.equal(planMaintenance(profiles['web-client'], 'remove').action, 'restore')
  const unpatchable = { ...profiles['tauri-host'], patch: { allowed: false, surface: 'tauri-host', reasonCode: 'host-tauri-patch-refused' } }
  assert.deepEqual([planMaintenance(unpatchable, 'install').status, planMaintenance(unpatchable, 'install').reasonCode], ['refused', 'host-tauri-patch-refused'])
  for (const kind of ['official-unsupported', 'none']) {
    assert.equal(planMaintenance({ ...profiles['desktop-bridge'], kind }, 'install').status, 'refused')
  }
  assert.equal(planMaintenance(undefined, 'install').status, 'refused')
})

test('the runner calls owners in stage order and restores only after a write stage fails', async () => {
  const decision = planMaintenance(hostProfile({ web: true }), 'install')
  const success = recorder()
  const ok = await runMaintenancePlan(decision, success.adapters)
  assert.equal(ok.ok, true)
  assert.deepEqual(success.calls, ['precheck', 'backup', 'apply', 'verify'])
  assert.equal(ok.restored, undefined)

  const delegated = recorder()
  delete delegated.adapters.backup
  const run = await runMaintenancePlan(decision, delegated.adapters)
  assert.deepEqual(run.stages.map(entry => [entry.stage, entry.delegated === true]), [['precheck', false], ['backup', true], ['apply', false], ['verify', false]])

  const precheck = recorder()
  precheck.adapters.precheck = () => { precheck.calls.push('precheck'); return { ok: false, reason: 'not writable' } }
  const refused = await runMaintenancePlan(decision, precheck.adapters)
  assert.deepEqual([refused.ok, refused.failedStage, refused.restored], [false, 'precheck', undefined])
  assert.deepEqual(precheck.calls, ['precheck'], 'a failed precheck never writes nor restores')

  const verify = recorder()
  let restoredWith
  verify.adapters.verify = () => { verify.calls.push('verify'); return { ok: false, reason: 'mismatch' } }
  verify.adapters.restore = failure => { verify.calls.push('restore'); restoredWith = failure; return { ok: true } }
  const failed = await runMaintenancePlan(decision, verify.adapters)
  assert.deepEqual(verify.calls, ['precheck', 'backup', 'apply', 'verify', 'restore'])
  assert.deepEqual([failed.ok, failed.failedStage, failed.restored], [false, 'verify', true])
  assert.deepEqual(restoredWith, { stage: 'verify', value: { status: 'applied' } })

  const thrown = recorder()
  thrown.adapters.apply = () => { thrown.calls.push('apply'); throw new Error('disk full') }
  const crashed = await runMaintenancePlan(decision, thrown.adapters)
  assert.deepEqual(thrown.calls, ['precheck', 'backup', 'apply', 'restore'])
  assert.equal(crashed.failedStage, 'apply')
  assert.match(String(crashed.error), /disk full/)
})

test('a failed host patch commit keeps the patcher rollback: original bytes, no backup, no residue', async t => {
  const root = temporary(t)
  const { pkg, file } = webPackage(root)
  const failing = { ...fs, renameSync: () => { throw new Error('rename refused') } }
  const restoreCalls = []
  const adapters = hostPatchAdapters({
    action: 'install', directory: pkg,
    patcher: { applyHostPatch: directory => patcher.applyHostPatch(directory, { fs: failing }), restoreHostPatch: patcher.restoreHostPatch },
    admission: () => ({ canInstall: patcher.hostPatchStatus(pkg).status === 'absent', canRestore: false }),
  })
  const restore = adapters.restore
  const run = await runMaintenancePlan(planMaintenance(hostProfile({ web: true }), 'install'), { ...adapters, restore: failure => { restoreCalls.push(failure.stage); return restore(failure) } })
  assert.equal(run.ok, false)
  assert.equal(run.failedStage, 'verify')
  assert.equal(run.restored, true)
  assert.deepEqual(restoreCalls, ['verify'])
  assert.equal(run.stages.at(-1).delegated, true)
  assert.match(run.value.reason, /rename refused/)
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.deepEqual(readdirSync(join(pkg, 'lib')), ['client.js'])
  assert.equal(patcher.hostPatchStatus(pkg).status, 'absent')
})

test('the Web entry point still installs and restores through the shared plan', async t => {
  const root = temporary(t)
  const { file } = webPackage(root)
  const handler = createHostPatchMaintenance({ modules: () => ({ clientPath: () => file }), desktop: () => false,
    host: () => hostProfile({ web: true }) })
  const applied = await post(handler, 'install')
  assert.equal(applied.statusCode, 200)
  assert.equal(applied.body.hostPatch.status, 'applied')
  const restored = await post(handler, 'restore')
  assert.equal(restored.body.hostPatch.status, 'absent')
  assert.equal(readFileSync(file, 'utf8'), before)
  const again = await post(handler, 'restore')
  assert.equal(again.statusCode, 409, 'precheck refuses a restore with no applied patch')
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('a Desktop host profile cannot drive the Web host patch entry point', async t => {
  const root = temporary(t)
  const { file } = webPackage(root)
  const official = { schema: 'dsh.browser.compat/v1', kind: 'official-supported', os: 'win32', evidence: [], patch: { allowed: true, surface: 'desktop-bridge', reasonCode: 'host-official-supported' } }
  const handler = createHostPatchMaintenance({ modules: () => ({ clientPath: () => file }), desktop: () => false, host: () => official })
  const response = await post(handler, 'install')
  assert.equal(response.statusCode, 409)
  assert.equal(response.body.error, 'maintenance-surface-mismatch')
  assert.equal(readFileSync(file, 'utf8'), before)
})
