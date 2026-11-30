#!/usr/bin/env node
/** Print a redacted compatibility report. Read-only; redirect stdout if a file is wanted. */
import { readFileSync } from 'node:fs'

const { createCompatReport } = await import('../lib/browser-electron/compat-route.js')
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

try {
  process.stdout.write(JSON.stringify(createCompatReport({ pluginVersion: pkg.version }), null, 2) + '\n')
} catch (error) {
  console.error(`compat-report: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
