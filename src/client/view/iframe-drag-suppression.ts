/**
 * Keeps parent-window drags uninterrupted when the pointer crosses a guest iframe.
 *
 * A cross-origin iframe consumes the physical pointer stream once the cursor enters it; the
 * parent resize divider then stops receiving pointermove even though the drag began outside the
 * guest. Suppressing hit-testing only while an outside pointer is down preserves ordinary guest
 * interaction and lets the parent finish the drag.
 */
export class IframeDragSuppression {
  private frame: HTMLIFrameElement | undefined
  private readonly activePointers = new Set<number>()
  private suppressed: { readonly element: HTMLIFrameElement; readonly pointerEvents: string } | undefined
  private listening = false

  private static pointerId(event: Event): number {
    const value = (event as PointerEvent).pointerId
    return Number.isSafeInteger(value) ? Number(value) : 0
  }

  private readonly begin = (event: Event): void => {
    const target = event.target
    if (target instanceof Node && this.frame?.contains(target) === true) return
    this.activePointers.add(IframeDragSuppression.pointerId(event))
    this.apply()
  }

  private readonly finish = (event: Event): void => {
    this.activePointers.delete(IframeDragSuppression.pointerId(event))
    if (this.activePointers.size === 0) this.apply()
  }

  private readonly finishReleased = (event: Event): void => {
    if ((event as PointerEvent).buttons === 0) this.finish(event)
  }

  /** Start observing parent-window pointer gestures. @returns nothing; use stop for cleanup. */
  start(): void {
    if (this.listening) return
    this.listening = true
    window.addEventListener('pointerdown', this.begin, true)
    window.addEventListener('pointerup', this.finish, true)
    window.addEventListener('pointercancel', this.finish, true)
    window.addEventListener('pointermove', this.finishReleased, true)
  }

  /** Stop observing gestures and restore any suppressed frame immediately. */
  stop(): void {
    if (!this.listening) return
    this.listening = false
    window.removeEventListener('pointerdown', this.begin, true)
    window.removeEventListener('pointerup', this.finish, true)
    window.removeEventListener('pointercancel', this.finish, true)
    window.removeEventListener('pointermove', this.finishReleased, true)
    this.activePointers.clear()
    this.apply()
  }

  /** Update the frame whose hit-testing is suppressed during a parent drag. */
  setFrame(frame: HTMLIFrameElement | undefined): void {
    this.restore()
    this.frame = frame
    this.apply()
  }

  private apply(): void {
    if (this.activePointers.size === 0 || this.frame === undefined) {
      this.restore()
      return
    }
    const frame = this.frame
    if (this.suppressed?.element !== frame) {
      this.restore()
      this.suppressed = { element: frame, pointerEvents: frame.style.pointerEvents }
    }
    frame.style.pointerEvents = 'none'
  }

  private restore(): void {
    const current = this.suppressed
    if (current === undefined) return
    this.suppressed = undefined
    current.element.style.pointerEvents = current.pointerEvents
  }
}
