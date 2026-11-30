/**
 * One plan/result flow for every explicit maintenance surface: Desktop bridge, DSH Tauri host
 * patch and Web client patch. Planning is pure: it reads a HostProfile and returns a decision with
 * ordered precheck/backup/apply/verify/restore steps that name the existing owners. Running a plan
 * only calls adapters supplied by those owners' explicit entry points; this module never touches
 * the filesystem, starts processes or probes the host itself.
 * @module dsh-browser/browser-electron/maintenance-orchestrator
 */
import { AUTOMATIC_MAINTENANCE_ROUTE, BRIDGE_ACTION_ROUTE, HOST_PATCH_ROUTE } from '../../assets/browser-policy.mjs'
import { COMPAT_SCHEMA, type CompatSchemaVersion, type EvidenceRef, type HostProfile } from '../compat/contracts.ts'
import { evidence } from '../compat/fact-utils.ts'
import type { HostPatchResult } from './bridge-install.ts'

export type MaintenanceSurface = 'desktop-bridge' | 'tauri-host' | 'web-client'
export type MaintenanceIntent = 'install' | 'remove'
export type MaintenanceStage = 'precheck' | 'backup' | 'apply' | 'verify' | 'restore'

/** Stage order is part of the contract: restore only ever follows a failed backup, apply or verify. */
export const MAINTENANCE_STAGES: readonly MaintenanceStage[] = Object.freeze(['precheck', 'backup', 'apply', 'verify', 'restore'])

export interface MaintenanceStep {
  readonly stage: MaintenanceStage
  /** Existing modules that own this stage; the orchestrator adds no second implementation. */
  readonly owners: readonly string[]
  readonly writes: boolean
  readonly when: 'always' | 'on-failure'
  /** Performed atomically inside another stage's owner (e.g. the patcher's own backup/rollback). */
  readonly delegated?: MaintenanceStage
}

export interface MaintenanceDecision {
  readonly schema: CompatSchemaVersion
  readonly feature: 'maintenance.patch'
  readonly status: 'planned' | 'refused'
  readonly intent: MaintenanceIntent
  readonly surface: MaintenanceSurface | 'none'
  /** The surface-native action the existing entry point accepts. */
  readonly action?: 'install' | 'uninstall' | 'restore'
  readonly reasonCode: string
  /** Routes that perform the writes; a refused decision names none. */
  readonly entryPoints: readonly string[]
  readonly steps: readonly MaintenanceStep[]
  readonly evidence: readonly EvidenceRef[]
}

const step = (entry: MaintenanceStep): MaintenanceStep => Object.freeze({ ...entry, owners: Object.freeze([...entry.owners]) })

function desktopBridgeSteps(intent: MaintenanceIntent): readonly MaintenanceStep[] {
  const installer = 'desktop-bridge/install.mjs'
  return [
    step({ stage: 'precheck', owners: ['desktop-identity#readDesktopIdentity', 'automatic-maintenance#preflightReinstall'], writes: false, when: 'always' }),
    step({ stage: 'backup', owners: [installer], writes: true, when: 'always', delegated: 'apply' }),
    step({ stage: 'apply', owners: ['bridge-maintenance#prepareBridgeMaintenance', 'maintenance-broker#launchMaintenanceBroker',
      intent === 'install' ? 'bridge-install#runBridgeAction(install)' : 'bridge-install#runBridgeAction(uninstall)'], writes: true, when: 'always' }),
    step({ stage: 'verify', owners: ['bridge-install#waitForBridgeActionCompletion', 'bridge-install#waitForRestartedBridge'], writes: false, when: 'always' }),
    step({ stage: 'restore', owners: ['automatic-maintenance#runReinstallTransaction', `${installer} --revert`], writes: true, when: 'on-failure' }),
  ]
}

function hostPatchSteps(intent: MaintenanceIntent): readonly MaintenanceStep[] {
  const patcher = 'dsh-host-patch/apply.mjs'
  return [
    step({ stage: 'precheck', owners: ['host-patch-maintenance#createHostPatchMaintenance', `${patcher}#hostPatchStatus`], writes: false, when: 'always' }),
    step({ stage: 'backup', owners: [`${patcher}#${intent === 'install' ? 'applyHostPatch' : 'restoreHostPatch'}`], writes: true, when: 'always', delegated: 'apply' }),
    step({ stage: 'apply', owners: [`${patcher}#${intent === 'install' ? 'applyHostPatch' : 'restoreHostPatch'}`], writes: true, when: 'always' }),
    step({ stage: 'verify', owners: [`${patcher}#hostPatchStatus`], writes: false, when: 'always' }),
    step({ stage: 'restore', owners: [`${patcher}#transactional-rollback`], writes: true, when: 'on-failure', delegated: 'apply' }),
  ]
}

function refused(host: HostProfile | undefined, intent: MaintenanceIntent, reasonCode: string, detail: string): MaintenanceDecision {
  return Object.freeze({
    schema: COMPAT_SCHEMA, feature: 'maintenance.patch', status: 'refused', intent,
    surface: host === undefined || host.patch.surface === 'none' ? 'none' : host.patch.surface,
    reasonCode, entryPoints: Object.freeze([]), steps: Object.freeze([]),
    evidence: Object.freeze([...host?.evidence ?? [], evidence('maintenance-orchestrator', 'verified', detail)]),
  })
}

/**
 * Plan one explicit maintenance action for a host. Only official DSH Desktop, DSH Tauri and the
 * Web client have plans; every other host, and any host whose profile refuses patching, gets a
 * refused decision with no steps and no entry points.
 */
export function planMaintenance(host: HostProfile | undefined, intent: MaintenanceIntent): MaintenanceDecision {
  if (intent !== 'install' && intent !== 'remove') throw new Error('maintenance intent must be install or remove')
  if (host === undefined || host.kind === 'none') return refused(host, intent, 'maintenance-host-absent', 'no maintainable host was found')
  if (host.kind === 'third-party-shell') {
    return refused(host, intent, 'maintenance-third-party-refused', 'third-party desktop shells are never patched')
  }
  if (host.kind === 'official-unsupported') {
    return refused(host, intent, 'maintenance-official-unsupported', 'this official Desktop layout is not a supported patch target')
  }
  let surface: MaintenanceSurface
  let reasonCode: string
  if (host.kind === 'official-supported' && host.patch.surface === 'desktop-bridge' && host.patch.allowed) {
    surface = 'desktop-bridge'; reasonCode = 'maintenance-desktop-bridge-planned'
  } else if (host.kind === 'tauri' && host.patch.surface === 'tauri-host' && host.patch.allowed) {
    surface = 'tauri-host'; reasonCode = 'maintenance-tauri-host-planned'
  } else if (host.kind === 'web' && host.patch.surface === 'web-client') {
    // The Web profile does not probe the served bundle; the precheck stage is that probe.
    surface = 'web-client'; reasonCode = 'maintenance-web-precheck-required'
  } else {
    return refused(host, intent, host.patch.reasonCode, `host profile refuses ${host.patch.surface} maintenance`)
  }
  const bridge = surface === 'desktop-bridge'
  return Object.freeze({
    schema: COMPAT_SCHEMA, feature: 'maintenance.patch', status: 'planned', intent, surface,
    action: bridge ? (intent === 'install' ? 'install' : 'uninstall') : (intent === 'install' ? 'install' : 'restore'),
    reasonCode,
    entryPoints: Object.freeze(bridge ? [BRIDGE_ACTION_ROUTE, AUTOMATIC_MAINTENANCE_ROUTE] : [HOST_PATCH_ROUTE]),
    steps: Object.freeze(bridge ? desktopBridgeSteps(intent) : hostPatchSteps(intent)),
    evidence: Object.freeze([...host.evidence, evidence('maintenance-orchestrator', 'inferred', `${surface} plan from host profile ${host.kind}`)]),
  })
}

export interface MaintenanceStageOutcome {
  readonly ok: boolean
  readonly reason?: string
  /** True when the stage ran inside another stage's owner rather than as a separate call. */
  readonly delegated?: boolean
}

/** Effects supplied by an existing explicit entry point. */
export interface MaintenanceAdapters<T> {
  readonly precheck: () => MaintenanceStageOutcome | Promise<MaintenanceStageOutcome>
  /** Omit when the plan delegates backup to the apply owner. */
  readonly backup?: () => MaintenanceStageOutcome | Promise<MaintenanceStageOutcome>
  readonly apply: () => T | Promise<T>
  readonly verify: (value: T) => MaintenanceStageOutcome | Promise<MaintenanceStageOutcome>
  readonly restore: (failure: { readonly stage: MaintenanceStage; readonly value?: T }) => MaintenanceStageOutcome | Promise<MaintenanceStageOutcome>
}

export interface MaintenanceStageResult extends MaintenanceStageOutcome { readonly stage: MaintenanceStage }

export interface MaintenanceRunResult<T> {
  readonly schema: CompatSchemaVersion
  readonly ok: boolean
  readonly decision: MaintenanceDecision
  readonly stages: readonly MaintenanceStageResult[]
  readonly failedStage?: MaintenanceStage
  /** Whether a restore ran and reported success; undefined when no restore was needed. */
  readonly restored?: boolean
  readonly value?: T
  readonly error?: unknown
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Run a planned decision through its owner's adapters in stage order. A refused decision returns
 * immediately without calling any adapter. A failed precheck writes nothing and needs no restore;
 * a failed backup, apply or verify runs the owner's restore exactly once.
 */
export async function runMaintenancePlan<T>(decision: MaintenanceDecision, adapters: MaintenanceAdapters<T>): Promise<MaintenanceRunResult<T>> {
  const result = (fields: Omit<MaintenanceRunResult<T>, 'schema' | 'decision' | 'stages'>, stages: MaintenanceStageResult[]): MaintenanceRunResult<T> =>
    Object.freeze({ schema: COMPAT_SCHEMA, decision, stages: Object.freeze(stages), ...fields })
  if (decision.status !== 'planned') return result({ ok: false }, [])
  const plan = new Map(decision.steps.map(entry => [entry.stage, entry]))
  if (MAINTENANCE_STAGES.some(stage => !plan.has(stage))) return result({ ok: false, error: new Error('maintenance plan is incomplete') }, [])
  const stages: MaintenanceStageResult[] = []
  const attempt = async (stage: MaintenanceStage, run: () => MaintenanceStageOutcome | Promise<MaintenanceStageOutcome>): Promise<MaintenanceStageResult> => {
    let outcome: MaintenanceStageOutcome
    try { outcome = await run() } catch (error) { outcome = { ok: false, reason: failureReason(error) } }
    const entry = { stage, ...outcome }
    stages.push(entry)
    return entry
  }

  const precheck = await attempt('precheck', adapters.precheck)
  if (!precheck.ok) return result({ ok: false, failedStage: 'precheck' }, stages)

  let value: T | undefined
  let error: unknown
  let failedStage: MaintenanceStage | undefined
  const backupStep = plan.get('backup')!
  const backup = await attempt('backup', adapters.backup ?? (() => backupStep.delegated === undefined
    ? { ok: false, reason: 'the plan requires a separate backup but its owner supplied none' }
    : { ok: true, delegated: true }))
  if (!backup.ok) failedStage = 'backup'
  if (failedStage === undefined) {
    const apply = await attempt('apply', async () => {
      try { value = await adapters.apply(); return { ok: true } } catch (caught) { error = caught; throw caught }
    })
    if (!apply.ok) failedStage = 'apply'
  }
  if (failedStage === undefined) {
    const verify = await attempt('verify', () => adapters.verify(value as T))
    if (!verify.ok) failedStage = 'verify'
  }
  if (failedStage === undefined) return result({ ok: true, value: value as T }, stages)
  const stage = failedStage
  const restore = await attempt('restore', () => adapters.restore(value === undefined ? { stage } : { stage, value }))
  return result({ ok: false, failedStage, restored: restore.ok, ...value === undefined ? {} : { value }, ...error === undefined ? {} : { error } }, stages)
}

/** The subset of `dsh-host-patch/apply.mjs` the host patch adapters call. */
export interface HostPatcher {
  readonly applyHostPatch: (directory: string) => HostPatchResult
  readonly restoreHostPatch: (directory: string) => HostPatchResult
}

/**
 * Adapters for the Web client and Tauri host patch. They reuse the entry point's own admission
 * reading for precheck and the patcher's transaction for backup, apply and rollback.
 */
export function hostPatchAdapters(input: {
  readonly action: 'install' | 'restore'
  readonly directory: string
  readonly patcher: HostPatcher
  readonly admission: () => { readonly canInstall: boolean; readonly canRestore: boolean; readonly reason?: string }
}): MaintenanceAdapters<HostPatchResult> {
  const expected = input.action === 'install' ? 'applied' : 'absent'
  return {
    precheck: () => {
      const state = input.admission()
      return (input.action === 'install' ? state.canInstall : state.canRestore)
        ? { ok: true }
        : { ok: false, reason: state.reason ?? 'This action is not available for the served sidebar package.' }
    },
    apply: () => input.action === 'install' ? input.patcher.applyHostPatch(input.directory) : input.patcher.restoreHostPatch(input.directory),
    verify: result => result.status === expected ? { ok: true } : { ok: false, reason: result.reason ?? `host patch is ${result.status}` },
    // The patcher already rolled back inside its own transaction; report, never write again.
    restore: ({ value }) => /rollback failed/.test(value?.reason ?? '')
      ? { ok: false, delegated: true, reason: value?.reason }
      : { ok: true, delegated: true },
  }
}
