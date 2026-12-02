/**
 * Process-wide surface coordination facts shared by independently imported plugin module instances.
 * This module is the only authority allowed to store those facts on `globalThis`; callers use narrow
 * declarations/registrations instead of poking magic keys.
 * @module dsh-builtin-browser/host/surface-state
 */

const SLOT = '__dshBrowserSurfaceState'

export type BrowserSurface = 'panel' | 'builtin'

interface SurfaceState {
  declaredSurface?: BrowserSurface
  manualPanelRegistrations?: object[]
}

function state(): SurfaceState {
  const box = globalThis as unknown as Record<string, SurfaceState | undefined>
  box[SLOT] ??= {}
  return box[SLOT]!
}

/** Record the client shell's surface declaration. */
export function declareBrowserSurface(surface: BrowserSurface): void {
  state().declaredSurface = surface
}

/** Latest client shell declaration, when one has arrived. */
export function declaredBrowserSurface(): BrowserSurface | undefined {
  return state().declaredSurface
}

/** Test/disposal hook: forget the declaration rather than mutating process internals. */
export function clearBrowserSurfaceDeclaration(): void {
  delete state().declaredSurface
}

/** Register this composition's manual Web panel capability; the disposer withdraws exactly that registration. */
export function registerWebPanelManualNavigation(): () => void {
  const registration = {}
  const current = state()
  current.manualPanelRegistrations = [...current.manualPanelRegistrations ?? [], registration]
  return () => {
    const registrations = state().manualPanelRegistrations ?? []
    const index = registrations.lastIndexOf(registration)
    if (index >= 0) registrations.splice(index, 1)
  }
}

/** Whether any live composition has registered the manual Web panel carrier. */
export function webPanelManualNavigationAvailable(): boolean {
  return (state().manualPanelRegistrations ?? []).length > 0
}
