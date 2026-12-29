#!/usr/bin/env node
// Single source for the CI compatibility matrix. Adding a newer DSH line here automatically moves
// the coverage gate with it, so the gate cannot be left behind on an older prerelease.
const LANES = [
  { dsh: '0.2.2-rc.3', browser_suite: 'smoke' },
  { dsh: '0.2.2-rc.5', browser_suite: 'full' },
  { dsh: '0.2.3-alpha.3', browser_suite: 'smoke' },
  { dsh: '0.2.3-alpha.4', browser_suite: 'smoke' },
  { dsh: '0.3.0-alpha.1', browser_suite: 'smoke' },
  { dsh: '0.3.0-rc.1', browser_suite: 'smoke' },
  { dsh: '0.3.0-rc.2', browser_suite: 'smoke' },
  { dsh: '0.3.0-rc.3', browser_suite: 'smoke' },
  { dsh: '0.3.0-rc.4', browser_suite: 'smoke' },
  { dsh: '0.3.0-rc.5', browser_suite: 'smoke' },
  { dsh: '0.4.0-alpha.1', browser_suite: 'smoke' },
  { dsh: '0.4.0-alpha.2', browser_suite: 'smoke' },
  { dsh: '0.4.0-alpha.3', browser_suite: 'smoke' },
  { dsh: '0.4.0-rc.1', browser_suite: 'smoke' },
  { dsh: '0.4.0-rc.2', browser_suite: 'smoke' },
  { dsh: '0.4.1-alpha.1', browser_suite: 'smoke' },
]

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function parseVersion(version) {
  const match = VERSION.exec(version)
  if (match === null) throw new Error(`invalid semver version in CI compatibility matrix: ${version}`)
  return {
    release: match.slice(1, 4).map(Number),
    prerelease: match[4]?.split('.') ?? [],
  }
}

function compareIdentifiers(a, b) {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) return Number(a) - Number(b)
  if (aNumeric) return -1
  if (bNumeric) return 1
  return a.localeCompare(b)
}

export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  for (let index = 0; index < 3; index += 1) {
    const difference = left.release[index] - right.release[index]
    if (difference !== 0) return difference
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    if (left.prerelease[index] === undefined) return -1
    if (right.prerelease[index] === undefined) return 1
    const difference = compareIdentifiers(left.prerelease[index], right.prerelease[index])
    if (difference !== 0) return difference
  }
  return 0
}

export function compatibilityMatrix(lanes = LANES) {
  if (lanes.length === 0) throw new Error('the CI compatibility matrix is empty')
  const newest = lanes.reduce((best, lane) => compareVersions(lane.dsh, best.dsh) > 0 ? lane : best)
  return {
    include: lanes.map(lane => ({ ...lane, coverage: lane === newest })),
  }
}

if (process.argv[1] !== undefined && import.meta.url === new URL(process.argv[1], 'file:').href) {
  process.stdout.write(JSON.stringify(compatibilityMatrix()))
}
