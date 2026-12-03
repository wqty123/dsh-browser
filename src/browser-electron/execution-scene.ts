/** Positive evidence that this process is the one-shot `dsh headless` CLI. */
export function oneShotHeadlessCli(argv: readonly string[] = process.argv): boolean {
  return argv[2] === 'headless'
}

/** What the composition can prove about the invoking surface, not whether a person exists anywhere. */
export type BrowserExecutionSurface = 'one-shot' | 'interactive' | 'unknown'

/**
 * Classify the invoking surface from positive evidence only. A one-shot process has no sidebar, but
 * it may still run on a machine with a display a person can use later; presentation and takeover
 * decisions must therefore remain per-page instead of being frozen into this process fact.
 */
export function browserExecutionSurface(facts: {
  readonly headlessCli: boolean
  readonly interactiveSurface: boolean
}): BrowserExecutionSurface {
  if (facts.headlessCli) return 'one-shot'
  if (facts.interactiveSurface) return 'interactive'
  return 'unknown'
}
