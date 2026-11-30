/**
 * HostProfile aggregation: turn the existing shell classification into the compatibility contract.
 * This module only adapts already-collected read-only facts; it does not patch, launch, or probe
 * write-capable maintenance paths.
 */
import type { DesktopShellReport } from '../browser-electron/desktop-shell.ts'
import { COMPAT_SCHEMA, type EvidenceRef, type HostProfile } from './contracts.ts'
import { evidence } from './fact-utils.ts'

export interface HostProfileInput {
  /** The existing read-only desktop shell report. Omit it for a web-only host fixture. */
  readonly shell?: DesktopShellReport
  readonly platform?: string
  readonly arch?: string
  /** Mark a host that is known to be the web client rather than merely "no desktop found". */
  readonly web?: boolean
  /** The running web client registry serves a writable supported sidebar bundle. */
  readonly webPatchable?: boolean
  readonly runtime?: string
  readonly at?: string
}

function osOf(platform: string | undefined): HostProfile['os'] {
  return platform === 'win32' || platform === 'darwin' || platform === 'linux' ? platform : 'other'
}

function patchOf(kind: HostProfile['kind'], shell: DesktopShellReport | undefined, webPatchable?: boolean): HostProfile['patch'] {
  if (kind === 'official-supported') {
    return {
      allowed: shell?.patchable === true,
      surface: 'desktop-bridge',
      reasonCode: shell?.patchable === true ? 'host-official-supported' : 'host-official-unpatchable',
    }
  }
  if (kind === 'tauri') {
    return {
      allowed: shell?.patchable === true,
      surface: 'tauri-host',
      reasonCode: shell?.patchable === true ? 'host-tauri-patchable' : 'host-tauri-patch-refused',
    }
  }
  if (kind === 'web') return { allowed: webPatchable === true, surface: 'web-client', reasonCode: webPatchable === true ? 'host-web-patchable' : webPatchable === false ? 'host-web-unpatchable' : 'host-web-patch-not-probed' }
  if (kind === 'third-party-shell') return { allowed: false, surface: 'none', reasonCode: 'host-third-party-readonly' }
  if (kind === 'official-unsupported') return { allowed: false, surface: 'none', reasonCode: 'host-official-unsupported' }
  return { allowed: false, surface: 'none', reasonCode: 'host-absent' }
}

/**
 * Build one HostProfile. An explicit web-client signal wins even when a desktop install is also
 * present: installing Desktop on the machine does not make this host process a Desktop host.
 */
export function hostProfile(input: HostProfileInput): HostProfile {
  const shell = input.shell
  const kind: HostProfile['kind'] = input.web === true ? 'web' : shell?.kind ?? 'none'
  const details: EvidenceRef[] = []
  if (shell !== undefined) {
    details.push(evidence('desktop-shell', shell.kind === 'none' ? 'absent' : 'verified', shell.reason ?? `${shell.kind} shell report`, input.at))
    if (shell.running !== undefined) details.push(evidence('tauri-runtime', 'probed', `running=${String(shell.running)}`, input.at))
  } else {
    details.push(evidence('desktop-shell', 'absent', 'no desktop shell report supplied', input.at))
  }
  if (input.web === true) details.push(evidence('web-client', 'inferred', `host is the web client; patchable=${String(input.webPatchable)}`, input.at))
  const runtime = input.runtime ?? shell?.runtime
  return {
    schema: COMPAT_SCHEMA,
    kind,
    os: osOf(input.platform ?? process.platform),
    arch: input.arch ?? process.arch,
    ...shell?.root === undefined ? {} : { root: shell.root },
    ...shell?.version === undefined ? {} : { version: shell.version },
    ...runtime === undefined ? {} : { runtime },
    patch: patchOf(kind, shell, input.webPatchable),
    evidence: Object.freeze(details),
  }
}
