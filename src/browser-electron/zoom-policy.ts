/** Keyboard and wheel zoom policy for the built-in Electron browser. */
import { clampZoom, ZOOM_STEP } from '../browser/zoom-range.ts'

export type ZoomAction = 'in' | 'out' | 'reset'

export interface ShortcutInput {
  readonly type: string
  readonly key?: string
  readonly control?: boolean
  readonly meta?: boolean
  readonly alt?: boolean
  readonly shift?: boolean
  readonly deltaY?: number
}

/** The zoom shortcut encoded by one key event, if it is one. */
export function zoomShortcut(input: ShortcutInput): ZoomAction | undefined {
  if (input.type !== 'keyDown') return undefined
  if ((input.control !== true && input.meta !== true) || input.alt === true) return undefined
  const key = String(input.key ?? '').toLowerCase()
  if (key === '=' || key === '+') return 'in'
  if (key === '-' || key === '_') return 'out'
  if (key === '0') return 'reset'
  return undefined
}

/** Apply one zoom action as a factor in the same 50%–300%, 10-point range as the sidebar chrome. */
export function zoomFactorAfter(current: number, action: ZoomAction): number {
  if (action === 'reset') return 1
  return clampZoom(clampZoom(current) + (action === 'in' ? ZOOM_STEP : -ZOOM_STEP))
}

/** Whether the key event is the reopen-closed-tab chord. */
export function isReopenClosedTab(input: ShortcutInput): boolean {
  return input.type === 'keyDown'
    && (input.control === true || input.meta === true)
    && input.shift === true
    && input.alt !== true
    && String(input.key ?? '').toLowerCase() === 't'
}

/** Whether the key event is the in-page-find chord. */
export function isFindShortcut(input: ShortcutInput): boolean {
  return input.type === 'keyDown'
    && (input.control === true || input.meta === true)
    && input.alt !== true
    && String(input.key ?? '').toLowerCase() === 'f'
}
