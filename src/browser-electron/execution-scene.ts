/** Positive evidence that this process is the one-shot `dsh headless` CLI. */
export function oneShotHeadlessCli(argv: readonly string[] = process.argv): boolean {
  return argv[2] === 'headless'
}

/** Whether the execution surface can involve a person, cannot involve one, or is not yet proven. */
export type BrowserInteractionCapability = 'collaborative' | 'unattended' | 'unknown'

/**
 * Classify collaboration capability from positive evidence only. Unknown deliberately preserves the
 * interactive default; adding a new host fact should narrow this instead of spreading argv checks.
 */
export function browserInteractionCapability(facts: {
  readonly headlessCli: boolean
  readonly interactiveSurface: boolean
}): BrowserInteractionCapability {
  if (facts.headlessCli) return 'unattended'
  if (facts.interactiveSurface) return 'collaborative'
  return 'unknown'
}
