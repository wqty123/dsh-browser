import { EXECUTION_SCHEMA, type ExecutionSnapshot, type PolicySnapshot, type RuntimePreferencesSnapshot } from './contracts.ts'
import { factHash } from './fact-utils.ts'

export function compileExecutionSnapshot(
  policy: PolicySnapshot,
  preferences: RuntimePreferencesSnapshot,
  createdAt = new Date().toISOString(),
): ExecutionSnapshot {
  return Object.freeze({
    schema: EXECUTION_SCHEMA,
    revision: factHash({ policy: policy.revision, preferences: preferences.revision }),
    policy,
    preferences,
    createdAt,
  })
}
