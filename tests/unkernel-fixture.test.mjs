import assert from 'node:assert/strict'
import test from 'node:test'

const enabled = process.env.UNKERNEL_FIXTURE === '1'

test('unkernel fixture boots Linux and exercises exec, files, and HTTP without entering plugin runtime', {
  skip: enabled ? false : 'opt-in spike; set UNKERNEL_FIXTURE=1 with Node 24 and the unkernel package installed',
  timeout: 90_000,
}, async () => {
  assert.ok(Number(process.versions.node.split('.')[0]) >= 24, `unkernel requires Node 24+, got ${process.version}`)
  let sdk
  try {
    sdk = await import('unkernel/node')
  } catch (error) {
    throw new Error(`install the spike fixture outside plugin runtime dependencies first: npm install --no-save unkernel (${error instanceof Error ? error.message : String(error)})`)
  }
  const { createKernel, fetchDistro, MemoryFs } = sdk
  const mem = new MemoryFs()
  mem.writeFile('/hello.txt', 'hello from host\n')
  mem.writeFile('/httpd.sh', `#!/bin/sh
read request
cr=$(printf "\\r")
while read header; do
  [ "$header" = "$cr" ] && break
  [ -z "$header" ] && break
done
printf 'HTTP/1.1 200 OK\\r\\nContent-Length: 10\\r\\nConnection: close\\r\\n\\r\\nfixture-ok'
`)
  const vm = await createKernel({ distro: await fetchDistro('alpine'), mounts: { '/mnt/host': mem } })
  try {
    const uname = await vm.exec('uname', ['-a'])
    assert.equal(uname.exitCode, 0)
    assert.match(uname.stdout, /aarch64 Linux/)

    const cat = await vm.exec('cat', ['/mnt/host/hello.txt'])
    assert.equal(cat.exitCode, 0)
    assert.equal(cat.stdout, 'hello from host\n')
    const write = await vm.exec('sh', ['-c', 'printf "guest write" > /mnt/host/from-guest.txt'])
    assert.equal(write.exitCode, 0)
    assert.equal(new TextDecoder().decode(mem.readFile('/from-guest.txt')), 'guest write')

    const start = await vm.exec('sh', ['-c', 'cp /mnt/host/httpd.sh /tmp/httpd.sh && chmod +x /tmp/httpd.sh && (nc -lk -p 8000 -e /tmp/httpd.sh >/tmp/httpd.log 2>&1 & echo started)'])
    assert.equal(start.exitCode, 0)
    await new Promise(resolve => setTimeout(resolve, 300))
    const response = await vm.fetch('http://localhost:8000/index.txt')
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-length'), '10')
    assert.equal(await response.text(), 'fixture-ok')
  } finally {
    await vm.stop()
  }
})
