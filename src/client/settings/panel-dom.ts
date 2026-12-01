import { nativeViews } from '../../compat/host-features.ts'
export function sessionIdOfElement(element) {
  const key = Object.keys(element).find(
    name => name.startsWith("__reactFiber$") || name.startsWith("__reactInternalInstance$"),
  )
  if (key === undefined) return null
  let fiber = element[key]
  let depth = 0
  while (fiber !== null && fiber !== undefined && depth < 60) {
    const props = fiber.memoizedProps
    if (props !== null && typeof props === "object" && typeof props.sessionId === "string") return props.sessionId
    fiber = fiber.return
    depth += 1
  }
  return null
}

/**
 * DSH 0.2.2-rc.3 has no `data-sidebar-right-session` markers, so its tab strip is found by its
 * CSS Modules class. This is the only class-name lookup: every shell with the markers takes
 * `panelRootsFor` instead.
 */
export const LEGACY_TAB_STRIP_SELECTOR = "[class*=_tabStrip]"

/**
 * This conversation's own sidebar strip, or null when the shell has not mounted it.
 *
 * Its presence is the precondition `openTabIn` needs: it is minted together with the
 * conversation's surface store, and a call for a conversation whose store was never
 * minted silently does nothing. Detecting it here turns that silence into a reason
 * the caller can report, instead of a page that never appears.
 */
export function tabStripFor(sessionId) {
  for (const strip of Array.from(document.querySelectorAll(LEGACY_TAB_STRIP_SELECTOR))) {
    if (sessionIdOfElement(strip) === sessionId) return strip
  }
  return null
}

/** rc.5 marks both SessionView and its nested SidebarPanel, including floating panes. */
export function panelRootsFor(sessionId) {
  const roots = Array.from(document.querySelectorAll("[data-sidebar-right-session]"))
  // Only shells without DOM ownership markers may use the legacy React adapter.
  return roots.length === 0 ? undefined : roots.filter(root => root.getAttribute("data-sidebar-right-session") === sessionId)
}

/**
 * Every live `<webview>` guest inside this conversation's panel subtree.
 *
 * The walk up stops the moment an ancestor carries ANOTHER conversation's sidebar, and that stop
 * condition is the whole point of this function. The shell mounts every conversation's panel in
 * the same document — hidden ones included — so one step too far lands on a subtree that holds
 * all of them, and the first guest found there belongs to whichever conversation the shell
 * happens to render first. Measured: a GitHub login page opened in a different conversation was
 * reported as this one's guest, which is the cross-conversation bleed this service exists to
 * prevent. A sibling strip is the exact, class-name-independent signature of having stepped
 * outside; a conversation may legitimately own more than one strip of its own, so the test is
 * "is there one that is NOT mine", never a count.
 */
export function guestsInPanel(sessionId) {
  const roots = panelRootsFor(sessionId)
  if (roots !== undefined) {
    // The nested markers can enumerate a guest twice. Its closest owner must still
    // name this session, so an embedded foreign session never enters the result.
    return Array.from(new Set(roots.flatMap(root => Array.from(root.querySelectorAll("webview"))))).filter(view => {
      try {
        return roots.includes(view.closest("[data-sidebar-right-session]"))
          && typeof view.getWebContentsId === "function" && view.getWebContentsId() > 0
      } catch { return false }
    })
  }
  const strip = tabStripFor(sessionId)
  if (strip === null) return []
  // Start at the strip itself: it is by construction this conversation's own, so the foreign test
  // below cannot trip on it, and a shell that renders the guest as a sibling of the strip is
  // still reached.
  let node = strip
  while (node !== null && node !== undefined && node !== document.body) {
    const foreign = Array.from(node.querySelectorAll(LEGACY_TAB_STRIP_SELECTOR))
      .some(el => sessionIdOfElement(el) !== sessionId)
    if (foreign) break
    const found = Array.from(node.querySelectorAll("webview")).filter(view => {
      try { return typeof view.getWebContentsId === "function" && view.getWebContentsId() > 0 }
      catch (error) { return false }
    })
    if (found.length > 0) return found
    node = node.parentElement
  }
  return []
}

/** Read this conversation's current guest, preferring the one actually drawn. */
export function guestStateFor(sessionId, tabId, initializationReader) {
  const roots = panelRootsFor(sessionId)
  if (roots === undefined ? tabStripFor(sessionId) === null : roots.length === 0) return { panel: false, guestId: null, url: "" }
  if (nativeViews() !== undefined && typeof tabId === "string") {
    const page = initializationReader?.current({ sessionId, tabId })
    return { panel: true, guestId: page?.guestId ?? null, url: page?.url ?? "", ...page?.generation === undefined ? {} : { nativeState: page } }
  }
  const guests = guestsInPanel(sessionId).filter(view => tabId === undefined
    || tabIdOfElement(view, new Set([tabId]), roots) === tabId)
  if (guests.length === 0) return { panel: true, guestId: null, url: "" }
  // A sidebar keeps every tab mounted (`keepMounted`), so a background tab's guest is
  // in the tree too. Prefer the one with a drawn box; fall back to the newest.
  const drawn = guests.find(view => {
    const rect = view.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  })
  const chosen = drawn === undefined ? guests[guests.length - 1] : drawn
  let url = ""
  try { url = String(chosen.getURL ? chosen.getURL() : "") } catch (error) { url = "" }
  try { return { panel: true, guestId: chosen.getWebContentsId(), url } }
  catch (error) { return { panel: true, guestId: null, url: "" } }
}

/** Resolve a shell tab by its stable id, never by the page's displayed title. */
export function tabIdOfElement(element, allowed, roots) {
  if (roots !== undefined) {
    const owner = element.closest("[data-sidebar-right-session]")
    if (!roots.includes(owner)) return null
    let id = null
    for (let node = element; node && node !== owner; node = node.parentElement) {
      for (const value of [node.getAttribute("data-sidebar-right-tab"), node.getAttribute("data-dockkit-tab")]) {
        if (value === null) continue
        if (id !== null && id !== value) return null
        id = value
      }
    }
    return allowed.has(id) ? id : null
  }
  const key = Object.keys(element).find(name => name.startsWith("__reactFiber$") || name.startsWith("__reactInternalInstance$"))
  let fiber = key === undefined ? null : element[key]
  for (let depth = 0; fiber && depth < 60; depth += 1, fiber = fiber.return) {
    const props = fiber.memoizedProps
    if (!props || typeof props !== "object") continue
    for (const id of [props.tabId, props.tab && props.tab.id]) {
      if (typeof id === "string" && allowed.has(id)) return id
    }
  }
  return null
}

