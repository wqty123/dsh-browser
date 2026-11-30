/**
 * Structured user actions for compatibility decisions. Decisions carry a bare `userAction` id; this
 * module is the one place that turns it into a UI-facing label and an explicit, user-triggered
 * intent. Pure and dependency-free so the settings panel can inline it.
 * @module dsh-browser/compat/user-actions
 */

export type CompatUserActionId =
  | 'choose-chrome'
  | 'choose-edge'
  | 'install-bridge'
  | 'enable-download'
  | 'enable-execute'
  | 'open-settings'
  | 'retry'
  | 'report-compatibility'

/**
 * - `settings`: a settings patch the user applies by clicking, exactly like the matching control;
 * - `maintenance`: guidance toward the existing bridge maintenance controls, never started here;
 * - `settings-page`: the remedy is a control already on the settings page;
 * - `retry`: re-read the report;
 * - `report`: open the read-only compatibility report.
 */
export type CompatUserActionKind = 'settings' | 'maintenance' | 'settings-page' | 'retry' | 'report'

export interface CompatUserAction {
  readonly id: CompatUserActionId
  readonly kind: CompatUserActionKind
  readonly labelKey: string
  readonly patch?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

export interface CompatUserActionSummary extends CompatUserAction {
  /** How many decisions ask for this action. */
  readonly count: number
  /** The features that ask for it, in catalog order. */
  readonly features: readonly string[]
}

const action = (entry: CompatUserAction): CompatUserAction => Object.freeze(entry)

export const COMPAT_USER_ACTIONS: Readonly<Record<CompatUserActionId, CompatUserAction>> = Object.freeze({
  'choose-chrome': action({ id: 'choose-chrome', kind: 'settings', labelKey: 'compat.action.choose-chrome', patch: { browser: { channel: 'chrome' } } }),
  'choose-edge': action({ id: 'choose-edge', kind: 'settings', labelKey: 'compat.action.choose-edge', patch: { browser: { channel: 'edge' } } }),
  'install-bridge': action({ id: 'install-bridge', kind: 'maintenance', labelKey: 'compat.action.install-bridge' }),
  'enable-download': action({ id: 'enable-download', kind: 'settings', labelKey: 'compat.action.enable-download', patch: { actions: { allowDownload: true } } }),
  'enable-execute': action({ id: 'enable-execute', kind: 'settings', labelKey: 'compat.action.enable-execute', patch: { actions: { allowExecute: true } } }),
  'open-settings': action({ id: 'open-settings', kind: 'settings-page', labelKey: 'compat.action.open-settings' }),
  retry: action({ id: 'retry', kind: 'retry', labelKey: 'compat.action.retry' }),
  'report-compatibility': action({ id: 'report-compatibility', kind: 'report', labelKey: 'compat.action.report-compatibility' }),
})

/** Display order: concrete remedies first, the report last. */
const ORDER: readonly CompatUserActionId[] = ['enable-execute', 'enable-download', 'choose-chrome', 'choose-edge', 'install-bridge', 'open-settings', 'retry', 'report-compatibility']

/** The structured action for a decision's `userAction`, or undefined for an absent/unknown id. */
export function compatUserAction(id: string | undefined): CompatUserAction | undefined {
  if (id === undefined || !Object.prototype.hasOwnProperty.call(COMPAT_USER_ACTIONS, id)) return undefined
  return COMPAT_USER_ACTIONS[id as CompatUserActionId]
}

/** Group decisions by their structured action; unknown ids are dropped rather than rendered raw. */
/**
 * Group decision remedies into UI actions. `withhold` drops remedies that would not help in this
 * environment (e.g. switching to a browser that is not installed).
 */
export function summarizeCompatUserActions(
  decisions: readonly { readonly feature: string; readonly userAction?: string }[],
  withhold: readonly CompatUserActionId[] = [],
): readonly CompatUserActionSummary[] {
  const grouped = new Map<CompatUserActionId, string[]>()
  for (const decision of decisions) {
    const mapped = compatUserAction(decision.userAction)
    if (mapped === undefined || withhold.includes(mapped.id)) continue
    const features = grouped.get(mapped.id) ?? []
    features.push(decision.feature)
    grouped.set(mapped.id, features)
  }
  return Object.freeze(ORDER.filter(id => grouped.has(id)).map(id => Object.freeze({
    ...COMPAT_USER_ACTIONS[id],
    count: grouped.get(id)!.length,
    features: Object.freeze(grouped.get(id)!),
  })))
}
