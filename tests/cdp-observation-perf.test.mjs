// Regression tests for the pierced CDP observation performance fixes and the OOPIF
// attach/context reuse fixes:
// - closedShadowRows skips the full pierced DOM.getDocument scan entirely when the cheap
//   in-page probe finds no shadow hosts (the common case on large pages),
// - DOM.getBoxModel probes are hard-capped instead of one serial round trip per candidate,
// - root-document closed shadow rows carry real in-viewport/near/fold geometry and honor
//   viewportOnly instead of hardcoded 'in viewport' answers,
// - Target.setAutoAttach is retried after a failure instead of never again for the tab,
// - cdpFrameOffset reads the frame tree once per measurement, not once per nesting level.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { closedShadowRows, mergeSnapshotObservation, mergeA11yObservation } from '../lib/browser-electron/provider-cdp-observation.js'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { makeHost } from './helpers/provider-host.mjs'

function closedTree(buttonCount) {
  const buttons = []
  for (let index = 0; index < buttonCount; index += 1) {
    buttons.push({
      nodeType: 1,
      nodeName: 'BUTTON',
      localName: 'button',
      backendNodeId: 100 + index,
      attributes: [],
      children: [{ nodeType: 3, nodeValue: `Pay ${index}` }],
    })
  }
  return {
    nodeType: 9,
    nodeName: '#document',
    children: [{
      nodeType: 1,
      nodeName: 'HTML',
      localName: 'html',
      children: [{
        nodeType: 1,
        nodeName: 'BODY',
        localName: 'body',
        children: [{
          nodeType: 1,
          nodeName: 'MY-WIDGET',
          localName: 'my-widget',
          backendNodeId: 50,
          attributes: [],
          shadowRoots: [{
            nodeType: 11,
            nodeName: '#shadow-root',
            shadowRootType: 'closed',
            children: buttons,
          }],
        }],
      }],
    }],
  }
}

function fakeTab(commands) {
  const calls = []
  return {
    calls,
    handle: {
      sendCommand: async (method, params) => {
        calls.push(method)
        return await commands(method, params)
      },
    },
  }
}

function observationCommands({ probe = 'scan', quadY = 10, tree = closedTree(4) } = {}) {
  return async (method, params) => {
    if (method === 'Runtime.evaluate') {
      const expression = params.expression ?? ''
      if (expression.includes('innerWidth')) return { result: { value: { width: 800, height: 600 } } }
      return { result: { value: probe } }
    }
    if (method === 'DOM.getDocument') return { root: tree }
    if (method === 'DOM.getBoxModel') return { model: { content: [10, quadY, 110, quadY, 110, quadY + 20, 10, quadY + 20] } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root', url: 'https://example.test/' } } }
    if (method === 'Target.getTargets') return { targetInfos: [] }
    return {}
  }
}

function fakeHost() {
  return {
    frameContexts: async () => [],
    frameOffset: async () => ({ x: 0, y: 0, width: 0, height: 0 }),
    attachFrame: async () => 'session',
    sendFrameCommand: async () => ({}),
  }
}

test('closedShadowRows skips the pierced scan when the probe finds no shadow hosts', async () => {
  const tab = fakeTab(observationCommands({ probe: 'skip' }))
  const scan = await closedShadowRows(fakeHost(), tab)
  assert.equal(scan.rows.length, 0)
  assert.ok(!tab.calls.includes('DOM.getDocument'), `no full-tree serialization (calls: ${tab.calls.join(',')})`)
  assert.ok(tab.calls.includes('Runtime.evaluate'), 'the cheap probe still ran')
})

test('closedShadowRows scans when the probe finds shadow hosts', async () => {
  const tab = fakeTab(observationCommands({ probe: 'scan' }))
  const scan = await closedShadowRows(fakeHost(), tab)
  assert.equal(scan.rows.length, 4)
  assert.ok(tab.calls.includes('DOM.getDocument'))
})

test('closedShadowRows scans anyway when the probe itself fails', async () => {
  const tab = fakeTab(async (method, params) => {
    if (method === 'Runtime.evaluate') throw new Error('renderer gone')
    return await observationCommands({ probe: 'skip' })(method, params)
  })
  const scan = await closedShadowRows(fakeHost(), tab)
  assert.equal(scan.rows.length, 4, 'a probe failure must not blind closed-shadow observation')
})

test('closedShadowRows caps DOM.getBoxModel probes at 60 regardless of candidate count', async () => {
  const tab = fakeTab(observationCommands({ probe: 'scan', tree: closedTree(140) }))
  const scan = await closedShadowRows(fakeHost(), tab)
  const boxProbes = tab.calls.filter(method => method === 'DOM.getBoxModel').length
  assert.equal(boxProbes, 60, `hard cap on box probes (got ${boxProbes})`)
  assert.equal(scan.rows.length, 60)
  assert.equal(scan.truncated, true, 'candidates beyond the probe cap report truncation')
  const smallScan = await closedShadowRows(fakeHost(), fakeTab(observationCommands({ probe: 'scan', tree: closedTree(4) })))
  assert.equal(smallScan.truncated, false, 'within-cap scans are not truncation')
})

test('snapshot root closed-shadow rows carry real geometry and viewportOnly drops off-screen rows', async () => {
  const tab = fakeTab(observationCommands({ probe: 'scan', quadY: 5000 }))
  const base = { url: 'https://example.test/', elements: [], truncated: false }
  const result = await mergeSnapshotObservation(fakeHost(), tab, '', base, { viewportOnly: true }, 1000, undefined, 60)
  assert.equal(result.elements.length, 0, 'below-fold closed-shadow rows are narrowed away by viewportOnly')

  const full = await mergeSnapshotObservation(fakeHost(), tab, '', base, {}, 1000, undefined, 60)
  assert.ok(full.elements.length > 0, 'rows are kept without viewportOnly')
  const row = full.elements.find(element => element.closedShadow === true)
  assert.equal(row.observationInView, false, 'a control at y=5000 in a 600px viewport is not in view')
  assert.equal(row.observationNear, false, 'nor near')
  assert.equal(row.observationPosition, 'below fold')
})

test('a11y root closed-shadow rows carry real geometry instead of hardcoded viewport answers', async () => {
  const tab = fakeTab(observationCommands({ probe: 'scan', quadY: 10 }))
  const base = { url: 'https://example.test/', count: 0, nodes: [], truncated: false }
  const result = await mergeA11yObservation(fakeHost(), tab, '', base, {}, 1000)
  const row = result.nodes.find(node => node.closedShadow === true)
  assert.ok(row, 'closed-shadow row present')
  assert.equal(row.observationInView, true)
  assert.equal(row.observationPosition, 'in viewport')

  const farTab = fakeTab(observationCommands({ probe: 'scan', quadY: -500 }))
  const above = await mergeA11yObservation(fakeHost(), farTab, '', base, {}, 1000)
  const aboveRow = above.nodes.find(node => node.closedShadow === true)
  assert.equal(aboveRow.observationPosition, 'above fold', 'scrolled-past rows read as above fold')
  assert.equal(aboveRow.observationInView, false)
})

function nestedFrameCommands(counts, { autoAttachFailures = 0 } = {}) {
  let autoAttachAttempts = 0
  return async (method, params) => {
    counts[method] = (counts[method] ?? 0) + 1
    if (method === 'Target.setAutoAttach') {
      autoAttachAttempts += 1
      if (autoAttachAttempts <= autoAttachFailures) throw new Error('debugger not ready')
      return {}
    }
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'root', url: 'https://example.test/' },
          childFrames: [
            { frame: { id: 'f1', url: 'https://one.test/' } },
            { frame: { id: 'f2', url: 'https://two.test/' } },
          ],
        },
      }
    }
    if (method === 'Target.getTargets') {
      return {
        targetInfos: [
          { targetId: 'root', type: 'page', url: 'https://example.test/' },
          { targetId: 't1', type: 'iframe', url: 'https://one.test/', parentId: 'root' },
          { targetId: 't2', type: 'iframe', url: 'https://two.test/', parentId: 't1' },
        ],
      }
    }
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
    if (method === 'DOM.getFrameOwner') return { backendNodeId: params.frameId === 'f2' ? 902 : 901 }
    if (method === 'DOM.getBoxModel') return { model: { content: [5, 5, 105, 5, 105, 55, 5, 55] } }
    if (method === 'Runtime.evaluate') return { result: { value: false } }
    return {}
  }
}

test('cdpFrameOffset reads the frame tree once for a nested measurement chain', async () => {
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const counts = {}
  const tab = fakeTab(nestedFrameCommands(counts))
  const offset = await provider.cdpFrameOffset(tab, 't2')
  assert.equal(offset.x, 10, 'offsets accumulate down the ancestor chain')
  assert.equal(counts['Page.getFrameTree'], 1, `one frame tree read per measurement (got ${counts['Page.getFrameTree']})`)
  assert.equal(counts['Target.getTargets'], 1, 'one target list read per measurement')
  provider.dispose()
})

test('Target.setAutoAttach is retried after the first attempt fails', async () => {
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const counts = {}
  const tab = fakeTab(nestedFrameCommands(counts, { autoAttachFailures: 1 }))
  await provider.cdpFrameContexts(tab)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(counts['Target.setAutoAttach'], 1, 'first attempt failed and was not retried synchronously')
  await provider.cdpFrameContexts(tab)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(counts['Target.setAutoAttach'], 2, 'a failed configure is retried on the next observation')
  await provider.cdpFrameContexts(tab)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(counts['Target.setAutoAttach'], 2, 'once configured, no further attempts')
  provider.dispose()
})

test('Target.setAutoAttach success is not re-sent for the tab', async () => {
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const counts = {}
  const tab = fakeTab(nestedFrameCommands(counts))
  await provider.cdpFrameContexts(tab)
  await new Promise(resolve => setTimeout(resolve, 20))
  await provider.cdpFrameContexts(tab)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(counts['Target.setAutoAttach'], 1, `configured once (got ${counts['Target.setAutoAttach']})`)
  provider.dispose()
})

test('snapshot and a11y candidate classification are bounded by elapsed scan budget', () => {
  const source = readFileSync(new URL('../src/browser-electron/provider-observation.ts', import.meta.url), 'utf8')
  assert.equal((source.match(/const classifyStart = Date\.now\(\)/g) ?? []).length, 2, 'both candidate classification passes own an elapsed budget')
  assert.match(source, /\(scanIndex & 31\) === 0 && Date\.now\(\) - classifyStart > SCAN_MS/)
  assert.match(source, /\(index & 31\) === 0 && Date\.now\(\) - classifyStart > SCAN_MS/)
  assert.equal((source.match(/scanHalted = true; candidates\.length = index; break/g) ?? []).length, 1, 'a partly classified a11y list is trimmed instead of ranking unclassified rows')
})

test('frame-context discovery sends a finite deadline instead of relying on the bridge 15s default', async () => {
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const seen = []
  const tab = {
    handle: {
      sendCommand: async (method, params, options) => {
        seen.push([method, options?.deadline])
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root', url: 'https://example.test/' } } }
        if (method === 'Target.getTargets') return { targetInfos: [] }
        return {}
      },
    },
  }
  const started = Date.now()
  await provider.cdpFrameContexts(tab)
  for (const method of ['Page.getFrameTree', 'Target.getTargets']) {
    const entry = seen.find(row => row[0] === method)
    assert.ok(entry, `${method} was sent`)
    assert.ok(Number.isFinite(entry[1]) && entry[1] > started && entry[1] - started <= 10_000, `${method} gets a bounded deadline`)
  }
  provider.dispose()
})
