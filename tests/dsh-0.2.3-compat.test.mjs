// DSH 0.2.3-alpha.3 compatibility contracts that the plugin can check by itself.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { gunzipSync } from 'node:zlib'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { BrowserToolError, toBrowserToolError } from '../src/tool-browser/errors.ts'
import { readSurface } from '../src/tool-browser/state.ts'
import { patchText } from '../dsh-host-patch/apply.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))

test('Node engines follow the DSH 0.2.3 floor', () => {
  assert.equal(manifest.engines.node, '^24.22.3 || >=26.13.1')
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-error'], 'workspace:^', 'HarnessError comes from the host')
})

test('tool failures carry a stable HarnessError code; cancellations and existing codes pass through', () => {
  const wrapped = toBrowserToolError(new TypeError('page closed'))
  assert.ok(wrapped instanceof HarnessError)
  assert.equal(wrapped.code, 'BROWSER_TOOL_FAILED')
  assert.ok(wrapped.message.startsWith('page closed\nerrorEvidence='), 'the model keeps the original message first and gets machine-readable recovery evidence')
  assert.ok(wrapped.cause instanceof TypeError)
  assert.ok(toBrowserToolError('plain').message.startsWith('plain\nerrorEvidence='))
  const coded = toBrowserToolError(Object.assign(new Error('old bridge'), { code: 'BROWSER_BRIDGE_VERSION_MISMATCH' }))
  assert.ok(coded instanceof HarnessError)
  assert.equal(coded.code, 'BROWSER_BRIDGE_VERSION_MISMATCH', 'an existing code is kept')

  const own = new BrowserToolError('waiting', 'BROWSER_TAKEOVER_PENDING')
  assert.equal(toBrowserToolError(own), own)
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
  assert.equal(toBrowserToolError(abort), abort)
  const controller = new AbortController(); controller.abort()
  const late = new Error('late')
  assert.equal(toBrowserToolError(late, controller.signal), late)
})

test('the surface is read from DSH_HOME only, never a machine-specific path', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-surface-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    assert.equal(readSurface(), 'panel', 'no settings yet')
    mkdirSync(join(home, 'dsh-builtin-browser-host'), { recursive: true })
    writeFileSync(join(home, 'dsh-builtin-browser-host', 'settings.json'), JSON.stringify({ browser: { surface: 'builtin' } }))
    assert.equal(readSurface(), 'builtin')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
  const walk = dir => readdirSync(dir).flatMap(name => {
    const full = join(dir, name)
    return statSync(full).isDirectory() ? walk(full) : [full]
  })
  for (const file of walk(join(repo, 'src'))) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /['"`][A-Za-z]:[\\/]dsh-home/i, `${file} has no hardcoded DSH home`)
  }
})

for (const version of ['0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-alpha.1']) test(`the host patch recognizes DSH ${version} and refuses mismatched artefacts`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-host-patch-023-'))
  try {
    const pkg = JSON.stringify({ name: '@deepseek-ai/dsh-client-ui-sidebar-right', version })
    writeFileSync(join(dir, 'package.json'), pkg)
    const script = join(repo, 'dsh-host-patch', 'apply.mjs')
    const run = command => {
      try {
        execFileSync(process.execPath, [script, command, dir], { encoding: 'utf8', stdio: 'pipe' })
        return { code: 0 }
      } catch (error) {
        return { code: error.status, result: JSON.parse(error.stdout) }
      }
    }
    // This release now has a spec, so the version on its own is no longer a reason to refuse. What
    // must still hold is that a package whose artefacts are missing (here: no lib/client.js) is
    // rejected without writing anything — that is the safety property, and it is version-agnostic.
    for (const command of ['status', 'apply']) {
      const { code, result } = run(command)
      assert.equal(code, 1, `${command} exits non-zero while the artefacts are missing`)
      assert.notEqual(result.status, 'unsupported version', `${version} has a spec now`)
      assert.ok(result.reason, `${command} explains why it refused`)
    }
    assert.deepEqual(readdirSync(dir), ['package.json'], 'no backup, no patched file')
    assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), pkg)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the alpha3 main-extension patch imports the runtime helpers it inserts', () => {
  const spec = JSON.parse(readFileSync(join(repo, 'dsh-host-patch', 'v023-alpha3.json'), 'utf8'))
  const main = spec.targets.find(target => target.id === 'main')
  assert.ok(main, 'alpha3 spec has a desktop main target')
  const importEdit = moduleName => {
    const edit = main.edits.find(edit => edit.before.includes(`from "${moduleName}"`))
    assert.ok(edit, `${moduleName} import is rewritten`)
    return edit.after
  }
  const inserted = main.edits.map(edit => edit.after).join('\n')
  const use = name => new RegExp(`(?<![\\w$])${name}(?![\\w$])`)
  for (const name of ['realpath', 'relative', 'pathToFileURL', 'chmod']) {
    assert.match(inserted, use(name), `${name} is used by inserted main-extension code`)
  }
  assert.match(importEdit('node:fs/promises'), /\bchmod\b/, 'chmod is imported for persistent browser profile preparation')
  assert.match(importEdit('node:fs/promises'), /\brealpath\b/, 'realpath is imported for extension discovery')
  assert.match(importEdit('node:path'), /\brelative\b/, 'relative is imported for package containment checks')
  assert.match(importEdit('node:url'), /\bpathToFileURL\b/, 'pathToFileURL is imported for dynamic extension loading')
})

test('the alpha3 will-quit patch exits instead of re-quitting and keeps its watchdog referenced', () => {
  // Regression: on signed alpha3 the sidebar-storage will-quit handler prevented the quit,
  // flushed, then re-called app.quit() — but by then every window was closed, so Electron
  // never emitted OnWindowAllClosed again, the quit FSM wedged, and the process stayed
  // alive and windowless holding the single-instance lock (the maintenance quit timed out
  // and cancelled the reinstall). Exiting directly is the fix; the bounded watchdog must
  // also stay referenced so quit teardown cannot starve it.
  const spec = JSON.parse(readFileSync(join(repo, 'dsh-host-patch', 'v023-alpha3.json'), 'utf8'))
  const main = spec.targets.find(target => target.id === 'main')
  const quit = main.edits.find(edit => edit.after.includes('browserGuests.shutdown()'))
  assert.ok(quit, 'the sidebar-storage will-quit edit is present')
  assert.match(quit.after, /sidebarStorageClosed = true;[\s\S]*app\.exit\(0\);[\s\S]*\}\)/,
    'the re-quit exits the process directly')
  assert.equal(/sidebarStorageClosed = true;[\s\S]*app\.quit\(\);/.test(quit.after), false,
    'no re-quit survives in the will-quit handler')
  assert.equal(quit.after.includes('force.unref'), false,
    'the watchdog must stay referenced or Electron teardown can starve it before it fires')
  assert.ok(quit.after.includes('force.ref()'), 'the explicitly referenced watchdog is also the revision marker')
  const wholeSpec = JSON.stringify(spec)
  assert.equal(wholeSpec.includes('setTimeout(resolve, 15000)'), false, 'the superseded 15-second maintenance watchdog stays removed')
  const pristine = quit.before
  assert.match(patchText(pristine, { file: 'lib/main.js', marker: 'browserGuests.shutdown()', edits: [quit] }), /app\.exit\(0\)/,
    'the patched block parses through patchText')
})

test('the alpha-line spec resolves against the installed DSH artefacts when they are present', t => {
  const sidebar = join(repo, 'node_modules', '@deepseek-ai', 'dsh-client-ui-sidebar-right')
  const manifestPath = join(sidebar, 'package.json')
  const bundle = join(sidebar, 'lib', 'client.js')
  if (!existsSync(manifestPath) || !existsSync(bundle)) {
    t.skip('dsh-client-ui-sidebar-right is not installed with a built bundle')
    return
  }
  const installed = JSON.parse(readFileSync(manifestPath, 'utf8')).version
  const specVersions = ['0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-alpha.1']
  if (!specVersions.includes(installed)) {
    t.skip(`installed sidebar is ${installed}; no alpha-line spec claims it`)
    return
  }
  const script = join(repo, 'dsh-host-patch', 'apply.mjs')
  const out = execFileSync(process.execPath, [script, 'status', sidebar], { encoding: 'utf8', stdio: 'pipe' })
  const result = JSON.parse(out)
  assert.equal(result.status, 'absent', 'ready to apply: version accepted and every anchor resolved')

  // The alpha lines minify the sidebar onto lines whose method boundaries differ from alpha.2. Apply
  // the patch to a disposable copy and parse the result: a missed brace there is otherwise only found
  // after the host has already loaded a broken client bundle.
  const copy = mkdtempSync(join(tmpdir(), 'dsh-alpha-patch-client-'))
  try {
    mkdirSync(join(copy, 'lib'), { recursive: true })
    writeFileSync(join(copy, 'package.json'), readFileSync(manifestPath))
    const original = readFileSync(bundle, 'utf8')
    writeFileSync(join(copy, 'lib', 'client.js'), original)
    execFileSync(process.execPath, [script, 'apply', copy], { encoding: 'utf8', stdio: 'pipe' })
    const patched = readFileSync(join(copy, 'lib', 'client.js'), 'utf8')
    new vm.Script(patched)
    execFileSync(process.execPath, ['--check', join(copy, 'lib', 'client.js')], { stdio: 'pipe' })
    assert.match(patched, /occurrence,retainTab,active,renderingHeld,useShortcuts/, 'RightbarSeat accepts the render hold passed to SidebarPanel')
    const declared = new Set([...patched.matchAll(/(?:let|var|const|function|class)\s+(_deepseek_ai\w*)/g)].map(match => match[1]))
    const used = new Set([...patched.matchAll(/\b(_deepseek_ai\w*)/g)].map(match => match[1]))
    assert.deepEqual([...used].filter(name => !declared.has(name)), [], 'patched bundle only references bindings it declares')
    execFileSync(process.execPath, [script, 'restore', copy], { encoding: 'utf8', stdio: 'pipe' })
    assert.equal(readFileSync(join(copy, 'lib', 'client.js'), 'utf8'), original, 'restore is byte-identical')

    const target = join(copy, 'lib', 'client.js')
    if (installed === '0.2.3-alpha.3') {
      for (const revision of [1, 2, 3, 4, 6, 7, 8, 9, 10]) {
        const previous = JSON.parse(gunzipSync(readFileSync(join(repo, 'dsh-host-patch', `v023-alpha3-revision${revision}.json.gz`))).toString('utf8'))
        const previousTarget = previous.targets.find(item => item.id === 'client')
        writeFileSync(target, patchText(original, previousTarget))
        writeFileSync(target + '.before-dsh-host-patch', original)
        execFileSync(process.execPath, [script, 'apply', copy], { encoding: 'utf8', stdio: 'pipe' })
        assert.equal(readFileSync(target, 'utf8'), patched, `revision ${revision} upgrades byte-identical to the current patch`)
        execFileSync(process.execPath, [script, 'restore', copy], { encoding: 'utf8', stdio: 'pipe' })
        assert.equal(readFileSync(target, 'utf8'), original, 'restore after the upgrade is byte-identical')
      }
    }
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
})

test('the alpha3 slot release revokes immediately instead of queuing behind placement', () => {
  // Regression: release() chained bridge.revoke(id) behind the placement queue, so a hung
  // bridge.update wedged every later revoke — a restored tab's stale-attachment retry could
  // never release its slot (issue #173 F2). Revoke now fires at once and once more after the
  // queue settles; the host-side revoke is idempotent, so a late-finishing register is still
  // cleaned up.
  const spec = JSON.parse(readFileSync(join(repo, 'dsh-host-patch', 'v023-alpha3.json'), 'utf8'))
  const client = spec.targets.find(target => target.id === 'client')
  const edit = client.edits.find(edit => edit.after.includes('Sidebar native slot release failed'))
  assert.ok(edit, 'the slot-release edit is present')
  assert.match(edit.after, /revoke\(\);queue\.catch\(_error=>{}\)\.then\(\(\)=>revoke\(\)\)/,
    'revoke fires immediately, then once more after the queue settles')
  assert.equal(edit.after.includes('then(()=>bridge.revoke(id))'), false,
    'the revoke is no longer queued behind placement')
  const queued = 'queue.catch(_error=>{}).then(()=>bridge.revoke(id))'
  for (const revision of [1, 2, 3, 4, 6]) {
    const previous = JSON.parse(gunzipSync(readFileSync(join(repo, 'dsh-host-patch', `v023-alpha3-revision${revision}.json.gz`))).toString('utf8'))
    const previousTarget = previous.targets.find(item => item.id === 'client')
    assert.ok(JSON.stringify(previousTarget).includes(queued),
      `revision ${revision} patched output still carries the queued revoke, so the upgrade applies`)
  }
})
