/** Whether this process is the one-shot `dsh headless` CLI rather than an interactive surface. */
export function oneShotHeadlessCli(argv: readonly string[] = process.argv): boolean {
  return argv[2] === 'headless'
}
