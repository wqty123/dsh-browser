/**
 * Whether something else paints over a mounted <webview> guest.
 *
 * A webview composites above every element in the host document: DOM z-index
 * cannot cover it, so a modal or menu rendered over the sidebar area would
 * sit under the guest. The guest is sampled at several points across its
 * box (a cover over only one edge never reaches the center), and counts as
 * occluded while any sample's topmost element is not the guest itself,
 * inside it, or an ancestor of it. The ancestor case is what lets a hidden
 * guest restore itself: hit testing skips the hidden guest, so an uncovered
 * sample returns its container, which never counts as occlusion — while a
 * real cover still returns the covering element, even while the guest is
 * hidden.
 *
 * @param element - the mounted guest element.
 * @param tops - `document.elementFromPoint` results, one per sample point.
 * @param rect - the guest's layout box.
 * @param ignore - host elements sampled before the guest was inserted; they are part of the
 * existing layout rather than covers opened over it later.
 */
export function webviewOccluded(element: Element, tops: readonly (Element | null)[], rect: Pick<DOMRect, 'width' | 'height'>, ignore?: (element: Element) => boolean): boolean {
  if (rect.width <= 0 || rect.height <= 0) return true
  return tops.some(top => top !== null && ignore?.(top) !== true && top !== element && !element.contains(top) && !top.contains(element))
}

/**
 * The points hit-tested for a cover over the guest: a 3x3 grid pulled one
 * inset in from each edge plus the center, so a dropdown, menu or toast
 * over part of the box still lands on a sampled point.
 */
export function occlusionSamplePoints(rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>): readonly (readonly [number, number])[] {
  const insetX = Math.min(8, rect.width / 4)
  const insetY = Math.min(8, rect.height / 4)
  const xs = [rect.left + insetX, rect.left + rect.width / 2, rect.left + rect.width - insetX]
  const ys = [rect.top + insetY, rect.top + rect.height / 2, rect.top + rect.height - insetY]
  const points: [number, number][] = []
  for (const y of ys) for (const x of xs) points.push([x, y])
  return points
}
