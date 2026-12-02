import { test } from 'node:test'
import assert from 'node:assert/strict'
import { annotationLines, clearAnnotations, drawAnnotations } from '../lib/tool-browser/screenshot-annotations.js'

test('annotation helpers project labels and tolerate page races', async () => {
  assert.deepEqual(annotationLines([
    { id: 1, x: 10, y: 20, role: 'button', label: 'Save' },
    { id: 2, x: 30, y: 40, role: 'link', label: '' },
  ]), ['  [1] button "Save" @ 10,20', '  [2] link @ 30,40'])
  const rows = [{ id: 1, x: 1, y: 2, role: 'button', label: 'OK' }]
  assert.deepEqual(await drawAnnotations({ execute: async () => ({ ok: true, value: rows }) }, 'tab'), rows)
  assert.deepEqual(await drawAnnotations({ execute: async () => ({ ok: true, value: null }) }, 'tab'), [])
  await assert.rejects(drawAnnotations({ execute: async () => ({ ok: false, exception: 'denied' }) }, 'tab'), /could not annotate.*denied/u)
  await clearAnnotations({ execute: async () => ({ ok: true, value: true }) }, 'tab')
  await clearAnnotations({ execute: async () => { throw new Error('navigated') } }, 'tab')
})
