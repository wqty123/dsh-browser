import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { loadGuestCookies, localGuestCookies } from '../src/host/guest-cookie-store.ts'
import { GuestCookieJar } from '../src/host/guest-cookie-jar.ts'

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'guest-cookie-store-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('persistent and session cookies survive a real process restart without logging values', t => {
  const directory = fixture(t)
  const module = new URL('../lib/host/guest-cookie-store.js', import.meta.url).href
  const run = body => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import assert from 'node:assert/strict'; import { localGuestCookies } from ${JSON.stringify(module)};
      const jar = localGuestCookies(); const url = new URL('https://site.example/'); ${body}`], { encoding: 'utf8', env: { ...process.env, DSH_HOME: directory } })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
  }
  run(`jar.setCookies(url, ['PERSIST=kept; Secure; Max-Age=3600; Path=/', 'SESSION=restored; Path=/']);
    assert.equal(jar.getCookieHeader(url), 'PERSIST=kept; SESSION=restored');
    jar.setCookies(new URL('https://passport.example.test/'), ['LOGIN=yes; Domain=example.test; Secure; Path=/', 'HIDDEN=yes; Domain=example.test; Secure; HttpOnly; Path=/']);
    jar.setDocumentCookie(new URL('https://www.example.test/'), 'SCRIPT=yes; Domain=example.test; Path=/');`)
  run(`assert.equal(jar.getCookieHeader(url), 'PERSIST=kept; SESSION=restored');
    assert.equal(jar.getCookieHeader(new URL('https://www.example.test:8443/')), 'LOGIN=yes; HIDDEN=yes; SCRIPT=yes');
    assert.equal(jar.getDocumentCookie(new URL('https://www.example.test/')), 'LOGIN=yes; SCRIPT=yes');
    assert.equal(jar.getDocumentCookie(new URL('http://www.example.test/')), 'SCRIPT=yes');`)
  const storage = join(directory, 'dsh-builtin-browser-host', 'web-cookies')
  assert.deepEqual(readdirSync(storage), ['cookies.json'], 'one store, with no identity keys or temporary files')
  const file = join(storage, 'cookies.json')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort(), ['cookies', 'version'])
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).cookies.find(cookie => cookie.name === 'SESSION').expiresAt, undefined)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('legacy per-origin entries migrate to canonical host-only cookies without duplicate sending', t => {
  const directory = fixture(t), file = join(directory, 'cookies.json')
  const legacy = [
    { origin:'https://passport.example.test', name:'SAME', value:'https', path:'/', secure:false, httpOnly:false },
    { origin:'http://passport.example.test:8080', name:'SAME', value:'http-port', path:'/', secure:false, httpOnly:false },
    { origin:'https://passport.example.test:8443', name:'LOCKED', value:'private', path:'/account', secure:true, httpOnly:true, sameSite:'strict', expiresAt:Date.now()+3600000 },
  ]
  writeFileSync(file, JSON.stringify({version:1,cookies:legacy}))
  const jar = loadGuestCookies(directory)
  const migrated = JSON.parse(readFileSync(file,'utf8'))
  assert.equal(migrated.version, 1)
  assert.deepEqual(migrated.cookies, [
    {...legacy[1],domain:'passport.example.test',hostOnly:true},
    {...legacy[2],domain:'passport.example.test',hostOnly:true},
  ], 'later legacy records win because browser cookie identity is domain/path/name, not origin')
  const shared = new URL('https://passport.example.test:9443/account')
  assert.equal(jar.getCookieHeader(shared), 'LOCKED=private; SAME=http-port')
  assert.equal(jar.getDocumentCookie(shared), 'SAME=http-port')
  assert.equal(jar.getCookieHeader(new URL('https://child.passport.example.test/account')), undefined)
  assert.equal(jar.getCookieHeader(new URL('https://www.example.test/account')), undefined)
  assert.equal(loadGuestCookies(directory).getCookieHeader(shared), jar.getCookieHeader(shared))
  jar.setDocumentCookie(shared, 'SAME=new; Path=/')
  assert.equal(jar.getDocumentCookie(shared), 'SAME=new')
  assert.equal(loadGuestCookies(directory).getDocumentCookie(shared), 'SAME=new')
})

test('expiry, replacement by a session cookie, and explicit deletion remain effective after restart', t => {
  const directory = fixture(t)
  let now = Date.UTC(2030, 0, 1)
  t.mock.method(Date, 'now', () => now)
  const url = new URL('https://site.example/')
  const jar = loadGuestCookies(directory)
  jar.setCookies(url, ['SHORT=yes; Max-Age=1', 'LONG=yes; Max-Age=3600', 'DELETE=yes', 'PAST=yes', 'NEGATIVE=yes', 'REPLACE=yes; Max-Age=3600'])
  jar.setCookies(url, ['DELETE=gone; Max-Age=0', 'PAST=gone; Expires=Tue, 01 Jan 2000 00:00:00 GMT', 'NEGATIVE=gone; Max-Age=-1', 'REPLACE=session-only'])
  now += 1000
  assert.equal(loadGuestCookies(directory).getCookieHeader(url), 'LONG=yes; REPLACE=session-only')
  assert.equal(jar.getCookieHeader(url), 'LONG=yes; REPLACE=session-only')
})



test('cookie mutation preparation fails closed and empty batches do not refresh state', () => {
  const blocked = new GuestCookieJar(undefined, [], () => { throw new Error('lock unavailable') })
  blocked.setCookies(new URL('https://site.example/'), ['REFUSED=yes; Path=/'])
  assert.equal(blocked.getCookieHeader(new URL('https://site.example/')), undefined)

  let released = 0
  const memory = new GuestCookieJar(undefined, [], () => ({ release: () => { released++ } }))
  memory.setCookies(new URL('https://site.example/'), ['KEPT=yes; Path=/'])
  assert.equal(released, 1)
  memory.setCookies(new URL('https://site.example/'), [])
  assert.equal(released, 1, 'an empty batch does not open a transaction or refresh authoritative state')
  assert.equal(memory.getCookieHeader(new URL('https://site.example/')), 'KEPT=yes')
})

test('independent processes merge concurrent additions and deletions instead of overwriting the jar', async t => {
  const directory = fixture(t), ready = fixture(t)
  const module = new URL('../lib/host/guest-cookie-store.js', import.meta.url).href
  const seed = loadGuestCookies(directory)
  seed.setCookies(new URL('https://site.example/'), ['DELETE_ME=original; Path=/', 'UPDATE_ME=original; Path=/'])
  const child = `
    import { readdirSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { loadGuestCookies } from ${JSON.stringify(module)}
    const [directory, ready, worker] = process.argv.slice(1)
    const jar = loadGuestCookies(directory)
    writeFileSync(join(ready, worker), '')
    const deadline = Date.now() + 5000
    while (readdirSync(ready).length < 2 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const url = new URL('https://site.example/')
    if (worker === 'add') jar.setCookies(url, ['ADDED=yes; Path=/'])
    if (worker === 'delete') jar.setCookies(url, ['DELETE_ME=gone; Max-Age=0; Path=/', 'UPDATE_ME=updated; Path=/'])
  `
  const run = worker => new Promise((resolve, reject) => {
    const spawned = spawn(process.execPath, ['--input-type=module', '-e', child, directory, ready, worker], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    spawned.stderr.on('data', chunk => { stderr += chunk })
    spawned.on('error', reject)
    spawned.on('close', code => code === 0 ? resolve() : reject(new Error(`worker ${worker}: ${stderr}`)))
  })
  await Promise.all([run('add'), run('delete')])
  const header = loadGuestCookies(directory).getCookieHeader(new URL('https://site.example/')) ?? ''
  const pairs = header.split('; ').filter(Boolean).sort()
  assert.deepEqual(pairs, ['ADDED=yes', 'UPDATE_ME=updated'])
  assert.equal(readdirSync(directory).includes('cookies.json.lock'), false)
})


test('cookie identity excludes origin and a later explicit write wins across instances', t => {
  const directory = fixture(t)
  const first = loadGuestCookies(directory)
  const second = loadGuestCookies(directory)
  first.setCookies(new URL('https://site.example:8443/'), ['SHARED=first; Path=/'])
  second.setCookies(new URL('https://site.example:9443/'), ['SHARED=second; Path=/'])
  assert.equal(loadGuestCookies(directory).getCookieHeader(new URL('https://site.example/')), 'SHARED=second')
  assert.equal(second.getCookieHeader(new URL('https://site.example/')), 'SHARED=second', 'the merged live jar does not send duplicate origin variants')
})


test('a stale instance cannot overwrite a peer-protected HttpOnly or Secure cookie', t => {
  const directory = fixture(t), url = new URL('https://site.example/')
  const writer = loadGuestCookies(directory)
  const stale = loadGuestCookies(directory)
  writer.setCookies(url, ['PROTECTED=safe; Secure; HttpOnly; Path=/'])
  stale.setDocumentCookie(url, 'PROTECTED=forged; Path=/')
  assert.equal(loadGuestCookies(directory).getCookieHeader(url), 'PROTECTED=safe')
  assert.equal(stale.getCookieHeader(url), 'PROTECTED=safe')
  stale.setCookies(new URL('http://site.example/'), ['PROTECTED=insecure-forged; Path=/'])
  assert.equal(loadGuestCookies(directory).getCookieHeader(url), 'PROTECTED=safe')
  assert.equal(stale.getCookieHeader(url), 'PROTECTED=safe')
})

test('an explicit rewrite of the old value beats a peer deletion in lock order', async t => {
  const directory = fixture(t), ready = fixture(t)
  const module = new URL('../lib/host/guest-cookie-store.js', import.meta.url).href
  const seed = loadGuestCookies(directory)
  seed.setCookies(new URL('https://site.example/'), ['REWRITE=old; Path=/'])
  const child = `
    import { readdirSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { loadGuestCookies } from ${JSON.stringify(module)}
    const [directory, ready, worker] = process.argv.slice(1)
    const jar = loadGuestCookies(directory)
    const url = new URL('https://site.example/')
    const has = name => readdirSync(ready).includes(name)
    const waitFor = async name => {
      const deadline = Date.now() + 5000
      while (!has(name) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
    }
    writeFileSync(join(ready, 'loaded-' + worker), '')
    await waitFor('loaded-delete')
    await waitFor('loaded-rewrite')
    if (worker === 'delete') {
      jar.setCookies(url, ['REWRITE=gone; Max-Age=0; Path=/'])
      writeFileSync(join(ready, 'deleted'), '')
    } else {
      await waitFor('deleted')
      jar.setCookies(url, ['REWRITE=old; Path=/'])
    }
  `
  const run = worker => new Promise((resolve, reject) => {
    const spawned = spawn(process.execPath, ['--input-type=module', '-e', child, directory, ready, worker], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    spawned.stderr.on('data', chunk => { stderr += chunk })
    spawned.on('error', reject)
    spawned.on('close', code => code === 0 ? resolve() : reject(new Error(`worker ${worker}: ${stderr}`)))
  })
  await Promise.all([run('delete'), run('rewrite')])
  assert.equal(loadGuestCookies(directory).getCookieHeader(new URL('https://site.example/')), 'REWRITE=old')
})


test('a rolled-back failed write cannot overwrite a newer peer write during a later unrelated save', t => {
  const directory = fixture(t), file = join(directory, 'cookies.json'), url = new URL('https://site.example/')
  rmSync(file, { force: true })
  mkdirSync(file)
  const stale = loadGuestCookies(directory)
  stale.setCookies(url, ['CONTESTED=memory-only; Path=/'])
  assert.equal(stale.getCookieHeader(url), undefined)
  rmSync(file, { recursive: true })
  const peer = loadGuestCookies(directory)
  peer.setCookies(url, ['CONTESTED=newer; Path=/'])
  stale.setCookies(url, ['UNRELATED=yes; Path=/'])
  const header = loadGuestCookies(directory).getCookieHeader(url) ?? ''
  assert.deepEqual(header.split('; ').sort(), ['CONTESTED=newer', 'UNRELATED=yes'])
})

test('a persisted merge refreshes the live jar with cookies added by another instance', t => {
  const directory = fixture(t), url = new URL('https://site.example/')
  const first = loadGuestCookies(directory)
  const second = loadGuestCookies(directory)
  first.setCookies(url, ['FIRST=yes; Path=/'])
  assert.equal(second.getCookieHeader(url), undefined, 'no cross-instance read is invented before a write')
  second.setCookies(url, ['SECOND=yes; Path=/'])
  assert.deepEqual((second.getCookieHeader(url) ?? '').split('; ').sort(), ['FIRST=yes', 'SECOND=yes'])
  first.setCookies(url, ['THIRD=yes; Path=/'])
  assert.deepEqual((first.getCookieHeader(url) ?? '').split('; ').sort(), ['FIRST=yes', 'SECOND=yes', 'THIRD=yes'])
})

test('one shared jar per DSH_HOME, isolated from other DSH homes', t => {
  const directory = fixture(t)
  const other = fixture(t)
  const url = new URL('https://site.example/')
  const original = process.env.DSH_HOME
  t.after(() => { if (original === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = original })
  process.env.DSH_HOME = directory
  const jar = localGuestCookies()
  jar.setCookies(url, ['LOCAL=yes; Max-Age=3600'])
  assert.equal(localGuestCookies(), jar)
  process.env.DSH_HOME = other
  assert.equal(localGuestCookies().getCookieHeader(url), undefined)
  process.env.DSH_HOME = directory
  assert.equal(localGuestCookies().getCookieHeader(url), 'LOCAL=yes')
})

test('empty, corrupt and unwritable stores remain usable without disclosing stored values', t => {
  const directory = fixture(t)
  const file = join(directory, 'cookies.json')
  assert.equal(loadGuestCookies(directory).getCookieHeader(new URL('https://site.example/')), undefined)
  writeFileSync(file, 'CORRUPT_SECRET')
  assert.equal(loadGuestCookies(directory).getCookieHeader(new URL('https://site.example/')), undefined)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, cookies: [] })
  rmSync(file)
  const jar = loadGuestCookies(directory)
  rmSync(file)
  mkdirSync(file)
  assert.doesNotThrow(() => jar.setCookies(new URL('https://site.example/'), ['SECRET=value; Max-Age=3600']))
  assert.equal(jar.getCookieHeader(new URL('https://site.example/')), undefined, 'a failed persistent write rolls back instead of bypassing shared-state protections')
  assert.equal(loadGuestCookies(directory).getCookieHeader(new URL('https://site.example/')), undefined)
  assert.deepEqual(readdirSync(directory), [basename(file)])
})

test('an expired cookie value leaves the backing file on the next read, without a restart', async t => {
  const directory = fixture(t)
  const jar = loadGuestCookies(directory)
  const url = new URL('https://site.example/')
  jar.setCookies(url, ['EXPIRING=secret-value; Max-Age=1; Path=/'])
  const file = join(directory, 'cookies.json')
  assert.equal(readFileSync(file, 'utf8').includes('secret-value'), true)
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(jar.getCookieHeader(url), undefined)
  assert.equal(readFileSync(file, 'utf8').includes('secret-value'), false, 'the read-triggered eviction is persisted instead of memory-only')
})

test('an expired cookie value leaves the backing file even when nothing reads it again', async t => {
  const directory = fixture(t)
  const jar = loadGuestCookies(directory)
  const url = new URL('https://site.example/')
  jar.setCookies(url, ['UNREAD=secret-value; Max-Age=1; Path=/'])
  const file = join(directory, 'cookies.json')
  assert.equal(readFileSync(file, 'utf8').includes('secret-value'), true)
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && readFileSync(file, 'utf8').includes('secret-value')) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(readFileSync(file, 'utf8').includes('secret-value'), false, 'the expiry sweep persists the eviction without waiting for a read or a restart')
})
