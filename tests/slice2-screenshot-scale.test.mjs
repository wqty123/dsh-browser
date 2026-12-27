// #535 acceptance: a capped screenshot is a DPR-scaled bitmap; click x/y are CSS pixels.
import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mountCodeTools as mount } from './helpers/mount-code-tools.mjs'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64')
const shot = { dataUrl: `data:image/png;base64,${png.toString('base64')}`, width: 841, height: 960, viewportWidth: 980, viewportHeight: 1119 }

test('dsh_browser_screenshot reports the bitmap-to-CSS scale and click keeps CSS coordinates', async () => {
  const { tools, exec, calls } = mount({ screenshot: async () => shot }, { surface: 'tools' })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const tool = tools.get('dsh_browser_screenshot')
  const value = await tool.execute({}, exec)
  assert.equal(value.width, 841)
  assert.equal(value.height, 960)
  assert.equal(value.viewportWidth, 980)
  assert.equal(value.viewportHeight, 1119)
  assert.deepEqual(value.coordinateScale, { x: 1.1653, y: 1.1656 })
  const text = tool.output.render({}, value).map(block => block.text ?? '').join('\n')
  assert.match(text, /Multiply screenshot pixel coordinates by 1\.1653 \(x\) and 1\.1656 \(y\) for click x\/y/)
  assert.match(text, /annotated element x\/y values are already CSS coordinates/)
  await tools.get('dsh_browser_click').execute({ x: 265, y: 376 }, exec)
  assert.deepEqual(calls.find(([name]) => name === 'click')?.[1], { x: 265, y: 376 })
})

test('a full-page screenshot does not claim a viewport-to-bitmap coordinate scale', async () => {
  const { tools, exec } = mount({ screenshot: async () => shot }, { surface: 'tools' })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_screenshot').execute({ fullPage: true }, exec)
  assert.equal(value.viewportWidth, 980)
  assert.equal(value.coordinateScale, undefined)
})
