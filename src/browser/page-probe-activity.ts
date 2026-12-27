/**
 * Page-side instrumentation kept beside the main probe template: viewport layout epochs and
 * value-free trusted-human-event shapes. This file has no runtime imports on the host; both
 * exports are JavaScript source spliced into PROBE_INSTALL_SCRIPT.
 */

/** Install the layout epoch and its resize/scroll invalidation listeners in the probe scope. */
export const LAYOUT_EPOCH_SOURCE = [
  '  const bumpLayoutEpoch = () => { state.layoutEpoch = (Number(state.layoutEpoch) || 0) + 1 }',
  '  try {',
  '    const layoutListeners = []',
  '    const listenLayout = (target, type, options) => {',
  "      if (!target || typeof target.addEventListener !== 'function') return",
  '      target.addEventListener(type, bumpLayoutEpoch, options)',
  '      layoutListeners.push([target, type, options])',
  '    }',
  "    listenLayout(globalThis, 'resize', { passive: true })",
  "    listenLayout(globalThis, 'orientationchange', { passive: true })",
  "    listenLayout(globalThis.visualViewport, 'resize', { passive: true })",
  "    listenLayout(document, 'scroll', { capture: true, passive: true })",
  '    restore.push(() => {',
  '      for (const [target, type, options] of layoutListeners) {',
  '        try { target.removeEventListener(type, bumpLayoutEpoch, options) } catch (error) { /* document gone */ }',
  '      }',
  '    })',
  '  } catch (error) { /* layout events unavailable: the epoch stays stable for this document */ }',
].join('\n')

/** Record one redacted trusted-human-event shape; password fields never produce a shape. */
export const HUMAN_ACTIVITY_SOURCE = [
  '  const recordHumanActivityShape = (event, type, target) => {',
  '    try {',
  "      const targetType = target && target.type ? String(target.type).toLowerCase() : ''",
  "      const autocomplete = target && typeof target.getAttribute === 'function'",
  "        ? String(target.getAttribute('autocomplete') || '').toLowerCase() : ''",
  "      const sensitive = targetType === 'password' || autocomplete === 'current-password' || autocomplete === 'new-password'",
  '      if (sensitive) return',
  "      const tagName = target && target.tagName ? String(target.tagName).toLowerCase() : ''",
  "      const role = target && typeof target.getAttribute === 'function'",
  "        ? String(target.getAttribute('role') || '').slice(0, 80) : ''",
  "      const id = target && target.id ? String(target.id).slice(0, 120) : ''",
  "      const rect = target && typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null",
  '      state.human.events.push({',
  '        generation: state.human.generation,',
  "        kind: type || 'input',",
  '        at: state.human.at,',
  '        ...tagName ? { tag: tagName } : {},',
  '        ...targetType ? { type: targetType } : {},',
  '        ...role ? { role } : {},',
  '        ...id ? { id } : {},',
  '        ...rect ? { rect: { x: Math.round(Number(rect.x) || 0), y: Math.round(Number(rect.y) || 0), width: Math.round(Number(rect.width) || 0), height: Math.round(Number(rect.height) || 0) } } : {},',
  '      })',
  '      if (state.human.events.length > 12) state.human.events.splice(0, state.human.events.length - 12)',
  '    } catch (error) { /* a target without a safe shape is simply not recorded */ }',
  '  };',
].join('\n')
