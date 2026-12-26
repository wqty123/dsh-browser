/**
 * The 2.0 dual-mode tool surface: one compatibility runtime, two minimal projections.
 *
 * Standard mode leads with the persistent JavaScript REPL and exposes only the few
 * non-REPL shells a task can start from. PTC mode exposes the seven small primitives
 * an executor wants to bind (act is dsh_browser_do, fetch is dsh_browser_web_fetch)
 * and keeps dsh_browser_code as the raw-CDP escape hatch instead of hiding it.
 * Mode is a runtime fact supplied by the shared ToolRuntime, never a second registry.
 * @module dsh-browser/tool-browser/surface-projection
 */
import { ptcRuntimeActive } from '../compat/tool-runtime.ts'
import { CODE_TOOL } from './code-tool.ts'

/** Two projections of one runtime's compatibility-checked catalog. */
export type DualSurfaceMode = 'standard' | 'ptc'

/** Non-REPL shells for standard mode; dsh_browser_code is added below. */
export const STANDARD_SHELL_TOOLS: readonly string[] = Object.freeze([
  'dsh_browser_open',
  'dsh_browser_screenshot',
  'dsh_browser_web_fetch',
  'dsh_browser_request_takeover',
])

/** The seven PTC primitives (act = dsh_browser_do, fetch = dsh_browser_web_fetch). */
export const PTC_PRIMITIVE_TOOLS: readonly string[] = Object.freeze([
  'dsh_browser_open',
  'dsh_browser_tabs',
  'dsh_browser_snapshot',
  'dsh_browser_do',
  'dsh_browser_web_fetch',
  'dsh_browser_screenshot',
  'dsh_browser_request_takeover',
])

/** Complete standard-mode surface: the persistent REPL plus its shells. */
export const STANDARD_SURFACE_TOOLS: ReadonlySet<string> = new Set([CODE_TOOL, ...STANDARD_SHELL_TOOLS])
/** Complete PTC-mode surface: the seven primitives plus the raw-CDP escape hatch. */
export const PTC_SURFACE_TOOLS: ReadonlySet<string> = new Set([CODE_TOOL, ...PTC_PRIMITIVE_TOOLS])

/** The one mode authority: the existing scoped ptcRuntimeActive() probe. */
export function dualSurfaceMode(ctx: unknown, scope?: { readonly agent?: unknown }): DualSurfaceMode {
  return ptcRuntimeActive(ctx, scope) ? 'ptc' : 'standard'
}

/** Names one mode may expose from the compatibility-checked catalog. */
export function dualSurfaceTools(mode: DualSurfaceMode): ReadonlySet<string> {
  return mode === 'ptc' ? PTC_SURFACE_TOOLS : STANDARD_SURFACE_TOOLS
}

/** Whether the viewing agent sees the named dual-mode tool. */
export function dualSurfaceAllows(name: string, ctx: unknown, scope?: { readonly agent?: unknown }): boolean {
  return dualSurfaceTools(dualSurfaceMode(ctx, scope)).has(name)
}
