/** UI-facing meaning for machine decision actions. No browser or settings writes happen here. */
import type { CompatibilityDecision } from './contracts.ts'

export interface CompatUserAction {
  readonly id: string
  readonly kind: 'carrier' | 'settings' | 'maintenance' | 'retry' | 'diagnostic'
  readonly labelKey: string
  readonly detailKey: string
  readonly target?: 'chrome' | 'edge' | 'settings' | 'bridge' | 'report'
}

const ACTIONS: Readonly<Record<string, CompatUserAction>> = Object.freeze({
  'choose-chrome': { id: 'choose-chrome', kind: 'carrier', labelKey: 'compat.action.chooseChrome', detailKey: 'compat.action.chooseChrome.detail', target: 'chrome' },
  'choose-edge': { id: 'choose-edge', kind: 'carrier', labelKey: 'compat.action.chooseEdge', detailKey: 'compat.action.chooseEdge.detail', target: 'edge' },
  'install-bridge': { id: 'install-bridge', kind: 'maintenance', labelKey: 'compat.action.installBridge', detailKey: 'compat.action.installBridge.detail', target: 'bridge' },
  'enable-download': { id: 'enable-download', kind: 'settings', labelKey: 'compat.action.enableDownload', detailKey: 'compat.action.enableDownload.detail', target: 'settings' },
  'enable-execute': { id: 'enable-execute', kind: 'settings', labelKey: 'compat.action.enableExecute', detailKey: 'compat.action.enableExecute.detail', target: 'settings' },
  'open-settings': { id: 'open-settings', kind: 'settings', labelKey: 'compat.action.openSettings', detailKey: 'compat.action.openSettings.detail', target: 'settings' },
  retry: { id: 'retry', kind: 'retry', labelKey: 'compat.action.retry', detailKey: 'compat.action.retry.detail' },
  'report-compatibility': { id: 'report-compatibility', kind: 'diagnostic', labelKey: 'compat.action.report', detailKey: 'compat.action.report.detail', target: 'report' },
})

export function compatUserAction(id: string | undefined): CompatUserAction | undefined {
  return id === undefined ? undefined : ACTIONS[id]
}

/** Ordered unique actions a report asks the user to consider. */
export function compatUserActions(decisions: readonly CompatibilityDecision[]): readonly CompatUserAction[] {
  const out = new Map<string, CompatUserAction>()
  for (const decision of decisions) {
    const action = compatUserAction(decision.userAction)
    if (action !== undefined && !out.has(action.id)) out.set(action.id, action)
  }
  return Object.freeze([...out.values()])
}
