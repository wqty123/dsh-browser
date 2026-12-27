// #527: element comments and region screenshots reuse the existing reference store and
// composer-delivery queue; no new MCP tool is introduced.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserReferenceService } from '../lib/browser-reference/service.js'
import { ReferenceStore, manifestHashOf } from '../lib/browser-reference/store.js'
import { createDeliveryQueue } from '../lib/browser-reference/delivery.js'
import { referenceOwnerKey } from '../lib/reference-owner.js'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('dsh-annotation-test')])

function fixture(t, facts = {}, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-annotation-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const calls = []
  const base = {
    ok: true, probe: 'dsh-visible-facts', url: 'https://example.test/card', title: 'Card page',
    frameUrl: 'https://example.test/card', frameRoute: 'main', dpr: 1, scrollX: 0, scrollY: 10,
    viewportWidth: 800, viewportHeight: 600, visualScale: 1,
    rects: [{ x: 10, y: 20, width: 200, height: 100 }], multipleRanges: false,
    ...facts,
  }
  const host = {
    evaluate: async (_session, request) => {
      calls.push(request)
      if (request.script.includes('probe: "dsh-visible-facts"')) return JSON.stringify(base)
      throw new Error(`unexpected page script: ${request.script.slice(0, 80)}`)
    },
    exists: session => session === 'session-1',
    captureVisible: async (_session, clip) => { calls.push({ clip }); return { dataUrl: `data:image/png;base64,${PNG.toString('base64')}`, mime: 'image/png' } },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    newId: () => 'annotation-1',
    ...overrides,
  }
  const storePath = join(dir, 'refs.jsonl')
  const assets = join(dir, 'assets')
  const service = new BrowserReferenceService(host, new ReferenceStore(storePath), { assetDir: assets })
  return { dir, calls, host, service, assets, storePath }
}

test('an element comment becomes a screenshot reference with shape metadata and queues to the composer', async t => {
  const { dir, calls, service, assets } = fixture(t)
  const outcome = await service.captureAnnotation({ sessionId: 'session-1', selector: '#card', comment: 'Check this card' })
  assert.ok(outcome.reference)
  assert.deepEqual(outcome.failures, [])
  const reference = outcome.reference
  assert.equal(reference.referenceId, 'annotation-1')
  assert.equal(reference.owner.sessionId, referenceOwnerKey('session-1'))
  assert.equal(reference.owner.browserSessionId, 'session-1')
  assert.equal(reference.comment, 'Check this card')
  assert.equal(reference.annotation.selector, '#card')
  assert.equal(reference.annotation.note, 'Check this card')
  assert.deepEqual({ ...reference.annotation.rect }, { x: 10, y: 20, width: 200, height: 100 })
  assert.equal(reference.parts.length, 1)
  const part = reference.parts[0]
  assert.equal(part.type, 'image')
  assert.equal(part.representation, 'visible-snapshot')
  assert.equal(part.anchor.selector, '#card')
  assert.equal(part.anchor.visible.rects, 1)
  assert.equal(reference.manifestHash, manifestHashOf(reference))
  assert.ok(readFileSync(join(assets, `${part.assetKey}.bin`)).equals(PNG))
  assert.ok(calls.some(call => call.script && call.script.includes('document.querySelector(selector)')), 'the selector is resolved on the page')
  assert.deepEqual(calls.find(call => call.clip)?.clip, { x: 10, y: 30, width: 200, height: 100, scale: 1 })

  const queue = createDeliveryQueue({ path: join(dir, 'reference-deliveries.jsonl') })
  const record = queue.prepare(reference)
  assert.equal(record.state, 'prepared')
  assert.equal(record.snapshot.comment, 'Check this card')
  assert.equal(record.snapshot.annotation.selector, '#card')
  queue.dispose()
})

test('a viewport region screenshot uses the same reference path and rejects an unresolvable selector cleanly', async t => {
  const { service } = fixture(t, { rects: [{ x: 30, y: 40, width: 120, height: 80 }] })
  const region = await service.captureAnnotation({ sessionId: 'session-1', rect: { x: 30, y: 40, width: 120, height: 80 } })
  assert.ok(region.reference)
  assert.equal(region.reference.annotation.rect.width, 120)
  assert.equal(region.reference.parts[0].anchor.geometry.w, 120)
  assert.equal(region.reference.comment, undefined)
  const missing = fixture(t, { ok: false, reason: 'selector-no-match' })
  const failed = await missing.service.captureAnnotation({ sessionId: 'session-1', selector: '.missing' })
  assert.equal(failed.reference, undefined)
  assert.match(failed.failures[0].reason, /selector-not-visible/)
})
