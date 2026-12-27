import { BRIDGE_STATUS_ROUTE, OPEN_REQUEST_ROUTE } from '../../../assets/browser-policy.mjs'
import { nativeViews } from '../../compat/host-features.ts'
import {
  LEGACY_TAB_STRIP_SELECTOR,
  sessionIdOfElement,
  guestsInPanel,
  guestStateFor,
  panelRootsFor,
  tabIdOfElement,
  tabStripFor,
} from './panel-dom.ts'

export const OPEN_REQUEST_POLL_MS = 2000
/** Keep the idle cadence below the host's 10 s open-record TTL so a fresh open is never missed. */
export const OPEN_REQUEST_IDLE_MAX_MS = 6000

export function openRequestPollDelay(idlePolls) {
  if (idlePolls <= 0) return OPEN_REQUEST_POLL_MS
  return Math.min(OPEN_REQUEST_IDLE_MAX_MS, OPEN_REQUEST_POLL_MS * 2 ** idlePolls)
}

/** At most one polling loop per page, even when the client plugin remounts quickly. */
let stopActiveOpenRequestPolling = null

/**
 * Publish the service every host-side panel request goes through.
 *
 * The binding is separate from the publication so the API exists from the first
 * apply — a request arriving before `sidebarRight` is ready gets a named reason
 * rather than a missing global, which is indistinguishable from a bridge that
 * never loaded.
 */
export function installPanelService(ctx) {
  let sidebarRight = null
  let initializationReader = null
  const pendingTabs = new Map()
  const renderingHolds = new Map()
  function releaseRendering(token) {
    const hold = renderingHolds.get(token)
    if (hold === undefined) return
    renderingHolds.delete(token)
    clearTimeout(hold.timer)
    hold.release()
  }
  function releaseAllRendering() {
    for (const token of renderingHolds.keys()) releaseRendering(token)
  }
  function hasRenderingHold(sessionId) {
    return Array.from(renderingHolds.values()).some(hold => hold.sessionId === sessionId)
  }
  const initializing = new Map()
  /** The shell's own navigation service: `openSession` is how it is asked to DISPLAY a conversation. */
  let uiWorkspace = null
  // `inject` is how a client plugin waits for a service to appear. A host that does not offer it
  // — an older composition, or a harness that mounted this bundle for its settings panel alone —
  // must still get the panel, so the wait is skipped and the published API names the missing
  // service when it is called. Failing the whole apply here would take the settings panel down
  // with it, which is exactly the shape of regression this file has been bitten by before.
  if (typeof ctx.inject === "function") {
    ctx.inject(["sidebarBrowserInitialization"], (scope) => {
      const reader = scope.sidebarBrowserInitialization
      if (reader?.protocolVersion !== 1 || typeof reader.read !== "function") return
      initializationReader = reader
      scope.effect(() => () => {
        if (initializationReader === reader) initializationReader = null
      }, "dsh-builtin-browser: initialization receipt reader")
    })
    ctx.inject(["sidebarRight"], (scope) => {
      if (sidebarRight !== scope.sidebarRight) {
        releaseAllRendering()
        pendingTabs.clear()
      }
      sidebarRight = scope.sidebarRight
      scope.effect(() => () => {
        if (sidebarRight === scope.sidebarRight) {
          releaseAllRendering()
          sidebarRight = null
          pendingTabs.clear()
          for (const transaction of initializing.values()) transaction.controller.abort(new Error("the sidebar service was released"))
          initializing.clear()
        }
      }, "dsh-builtin-browser: conversation panel binding")
    })
    // A separate inject, deliberately: waiting for both services in one call would take the
    // panel down on a host that has the sidebar but not the workspace service (an older
    // composition), and the panel is the part that must keep working.
    ctx.inject(["uiWorkspace"], (scope) => {
      uiWorkspace = scope.uiWorkspace
      scope.effect(() => () => {
        if (uiWorkspace === scope.uiWorkspace) uiWorkspace = null
      }, "dsh-builtin-browser: workspace binding")
    })
  }
  /**
   * Place a tool-opened page into the Web sidebar.
   *
   * The desktop shell is told to place a tab through the bridge; the Web shell has no such channel, so
   * a page opened by a tool stayed inside the plugin's own browser while the panel showed nothing.
   * The host keeps the last open request in one slot; this poll turns it into a sidebar tab, which is
   * what makes "open it" a single call again.
   */
  /**
   * Which surface this shell should drive.
   *
   * Default "panel": the sidebar is the browsing surface. Appending ?browser-surface=builtin to the DSH
   * URL switches this window to the built-in browser for debugging DSH itself — no restart, no settings
   * file, and it cannot affect another window.
   * @returns the surface to declare.
   */
  function declaredSurface() {
    try {
      const wanted = new URLSearchParams(location.search).get("browser-surface")
      return wanted === "builtin" ? "builtin" : "panel"
    } catch { return "panel" }
  }
  /**
   * Newest open record timestamps already placed, keyed by conversation.
   *
   * A single global timestamp let one conversation's handled record hide another's, and lived only
   * in memory, so a refresh replayed the host slot. Persist a per-session map while still reading
   * the previous numeric key as a legacy fallback. Deliberately no expiry here: the host owns the
   * 10 s OPEN_REQUEST_TTL_MS slot and stops returning stale records.
   */
  const OPEN_HANDLED_KEY = "dsh-builtin-browser:last-open-handled"
  const lastOpenHandledBySession = (() => {
    const handled = new Map()
    try {
      const raw = sessionStorage.getItem(OPEN_HANDLED_KEY)
      if (raw !== null) {
        if (raw.trim().startsWith("{")) {
          const parsed = JSON.parse(raw)
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [session, at] of Object.entries(parsed)) {
              if (typeof at === "number" && Number.isFinite(at)) handled.set(session, at)
            }
          }
        } else {
          const value = Number(raw)
          if (Number.isFinite(value) && value > 0) handled.set("*", value)
        }
      }
    } catch { /* ignore unavailable sessionStorage */ }
    return handled
  })()

  function lastOpenHandledFor(sessionId) {
    return Math.max(lastOpenHandledBySession.get(sessionId) ?? 0, lastOpenHandledBySession.get("*") ?? 0)
  }

  /**
   * Remember a handled open across refreshes for this conversation only.
   * @param sessionId - the conversation that placed the open record.
   * @param at - that open record's timestamp in milliseconds.
   */
  function rememberOpenHandled(sessionId, at) {
    if (typeof sessionId !== "string" || sessionId === "") return
    lastOpenHandledBySession.delete("*")
    lastOpenHandledBySession.set(sessionId, at)
    try {
      sessionStorage.setItem(OPEN_HANDLED_KEY, JSON.stringify(Object.fromEntries(lastOpenHandledBySession)))
    } catch { /* ignore privacy-mode storage refusals */ }
  }

  const openRequestsInFlight = new Map()

  /** Single-flight open-request fetch per conversation. Returns true when a fresh open was handled. */
  function drainOpenRequest(sessionId, signal) {
    if (typeof sessionId !== "string" || sessionId === "") return Promise.resolve(false)
    const existing = openRequestsInFlight.get(sessionId)
    if (existing !== undefined) return existing
    const request = fetch(OPEN_REQUEST_ROUTE + "?session=" + encodeURIComponent(sessionId), {
      headers: { accept: "application/json" },
      ...signal === undefined ? {} : { signal },
    })
      .then(response => (response.ok ? response.json() : undefined))
      .then(body => {
        const open = body && body.open
        if (!open || typeof open.url !== "string" || typeof open.at !== "number") return false
        // Only act when the HOST says it is in panel mode. A host that predates the single-surface
        // switch still opens its own browser for every call, so placing a tab here as well produced TWO
        // live views of one page (the reported double-open). No echo, no tab.
        if (body.surface !== "panel") return false
        // A tool can run in a conversation other than the one currently on screen. The host's
        // open slot is global, but only the visible conversation's poller reads that slot.
        // Claim the owning conversation instead of dropping the record: its next poll will place
        // the tab. Without this, an off-screen open sits unhandled until waitForPage times out at 20s.
        const owner = typeof open.owner === "string" ? open.owner.replace(/^session-/, "") : sessionId
        if (owner !== sessionId) {
          if (owner !== "") claimConversation("session-" + owner)
          return false
        }
        if (open.at <= lastOpenHandledFor(sessionId)) return false
        const frame = document.querySelector('iframe[data-sidebar-browser-frame]')
        const already = frame !== null && decodeURIComponent(frame.getAttribute("src") || "").includes(encodeURIComponent(open.url).slice(0, 24))
        if (already) { rememberOpenHandled(sessionId, open.at); return true }
        rememberOpenHandled(sessionId, open.at)
        const api = globalThis.__dshBuiltinBrowser
        if (api && typeof api.openPanel === "function") api.openPanel("session-" + sessionId, open.url)
        return true
      })
      .catch(() => false)
      .finally(() => { if (openRequestsInFlight.get(sessionId) === request) openRequestsInFlight.delete(sessionId) })
    openRequestsInFlight.set(sessionId, request)
    return request
  }

  // An open record is explicit host work, not background housekeeping: unlike takeover/delivery
  // polls it must stay reachable while the window is hidden or minimized. Chrome can run a page
  // with no visible window; skipping hidden ticks there left every tool open waiting 20 s. Back off
  // while idle, catch up immediately when visible, and own every timer/listener on an effect.
  function startOpenRequestPolling() {
    if (typeof setInterval !== "function") return () => {}
    const abort = new AbortController()
    let stopped = false, pollInFlight = false, idlePolls = 0, nextPollAt = 0
    const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden"
    const poll = async (wake = false) => {
      if (stopped) return
      if (wake) { idlePolls = 0; nextPollAt = 0 }
      if (pollInFlight) return
      const sessionId = guestSession()
      if (typeof sessionId !== "string" || sessionId === "") return
      pollInFlight = true
      try {
        const found = await drainOpenRequest(sessionId, abort.signal)
        if (stopped) return
        if (found) { idlePolls = 0; nextPollAt = 0; return }
        idlePolls = Math.min(idlePolls + 1, 8)
        nextPollAt = Date.now() + openRequestPollDelay(idlePolls)
      } finally { pollInFlight = false }
    }
    const timer = setInterval(() => {
      if (stopped) return
      if (Date.now() < nextPollAt) return
      void poll(false)
    }, OPEN_REQUEST_POLL_MS)
    const onVisibility = () => { if (!hidden()) void poll(true) }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibility)
    }
    const stop = () => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibility)
      }
      abort.abort()
      openRequestsInFlight.clear()
      if (stopActiveOpenRequestPolling === stop) stopActiveOpenRequestPolling = null
    }
    return stop
  }
  /**
   * The conversation a proxied guest should attribute its quote to.
   *
   * \`screen()\` is empty for a brand-new conversation, but the shell already stamps the Session on its
   * own DOM; without this fallback the FIRST reference of a fresh conversation was silently dropped.
   * @returns the session id, or null when the shell exposes none.
   */
  function guestSession() {
    const normalise = (value) => (value.startsWith("session-") ? value.slice(8) : value)
    const direct = onScreenSession()
    if (typeof direct === "string" && direct !== "") return normalise(direct)
    try {
      const node = document.querySelector("[data-sidebar-right-session], [data-conversation-session]")
      const stamped = node === null ? null
        : node.getAttribute("data-sidebar-right-session") ?? node.getAttribute("data-conversation-session")
      // The shell stamps its DOM with a "session-<uuid>" prefix; the host's own registry (and the
      // capture route) key on the bare id, and an un-stripped value is refused as session-unavailable.
      if (typeof stamped === "string" && stamped !== "") return normalise(stamped)
    } catch { /* no DOM */ }
    return null
  }
  function onScreenSession() {
    try {
      const screen = sidebarRight === null || typeof sidebarRight.screen !== "function" ? undefined : sidebarRight.screen()
      return screen !== undefined && screen !== null && typeof screen.sessionId === "string" ? screen.sessionId : null
    } catch (error) {
      return null
    }
  }

  /** Display the owner of an explicit open request, including an already mounted hidden guest. */
  function claimConversation(sessionId) {
    if (hasRenderingHold(sessionId)) return false
    if (uiWorkspace === null || typeof uiWorkspace.openSession !== "function") return false
    // Already displayed? Then the shell needs no navigation: the panel simply has not been opened
    // yet, and `revealPlacedPanel` opens it. Re-opening the conversation a human is reading would
    // be a no-op at best and a view reset at worst.
    if (onScreenSession() === sessionId) return false
    try {
      uiWorkspace.openSession(sessionId)
      return true
    } catch (error) {
      return false
    }
  }

  /**
   * Make a page that has been PLACED actually appear: expand the column, focus its tab.
   *
   * A placed tab is not a shown page. The shell renders the body of the ACTIVE tab, and only
   * while the column is expanded. A collapsed column keeps the strip — so the read side still
   * reports `panel: true` — while no `<webview>` is ever created, and every guest read comes
   * back empty. That is the state that used to sit here for 20 s and then get reported as an
   * unusable panel: measured on the running shell as `panel: true`, `guestId: null` in the
   * renderer and `sidebar: []` from the bridge, with no carrier-side step that could have
   * fixed it, because nobody had ever asked the column to open.
   *
   * Both calls are layout commands on a conversation's own surface store — no input event, no
   * key dispatch, no element click. Two guards keep them from touching a conversation the
   * human is not reading:
   *   - only when `screen()` names THIS conversation. `screen()` is the shell's own answer to
   *     "which conversation is displayed", and `toggleExpanded` acts on exactly that one, so
   *     without this check an expand could fold the column a human is reading. A conversation
   *     that is displayed but was never opened (a fresh window has no right sidebar at all until
   *     something asks for it) passes this check — that case is why the DOM alone is not enough;
   *   - `focus` is scoped by the shell itself (a tab outside the mounted surface is ignored),
   *     so passing it a tab id from another conversation's list cannot move that view.
   *
   * @param sessionId - the conversation whose page was just placed.
   * A live guest may remain mounted while its column is folded, so it still needs this step.
   * @returns what was asked for, so a caller can tell "expanded" from "already visible", and
   *   `displayed` so it can tell "the shell is showing this conversation" from "it is not".
   */
  function revealPlacedPanel(sessionId, tabId) {
    if (sidebarRight === null) return {}
    const done = {}
    // Which conversation is the shell DISPLAYING? `screen()` answers it, and it is the question
    // that decides whether an expand call is safe: `toggleExpanded()` acts on the on-screen
    // session, so calling it for any other conversation would fold the column a human is reading.
    //
    // It also separates two states that the DOM alone cannot:
    //   - this conversation is displayed but its column has never been opened (a fresh window
    //     starts with no right sidebar at all) — expand, and the panel mounts;
    //   - another conversation is displayed — nothing here may touch the column; the claim step
    //     is what moves the shell, and the caller retries one render later.
    let onScreen = null
    try {
      onScreen = onScreenSession()
    } catch (error) {
      onScreen = null
    }
    if (onScreen !== sessionId) {
      done.displayed = false
      return done
    }
    done.displayed = true
    // Expansion happens before any screen() verdict: a side panel that was never opened has no
    // column to match, and bailing early there is exactly what left the page in a floating window.
    try {
      if (typeof sidebarRight.isExpanded === "function" && typeof sidebarRight.toggleExpanded === "function") {
        // `isExpanded()` is false both for "folded" and for "never opened". Both want the same
        // thing here, and `screen()` above has already established that the column being toggled
        // is THIS conversation's, so expanding cannot touch anybody else's.
        if (sidebarRight.isExpanded() === false) {
          sidebarRight.toggleExpanded()
          done.expanded = true
        }
      }
    } catch (error) {
      done.expandError = String(error?.message ?? error)
    }
    try {
      const tabs = typeof sidebarRight.tabsIn === "function" ? sidebarRight.tabsIn(sessionId) : []
      const page = Array.isArray(tabs) ? tabs.find(entry => entry !== null && typeof entry === "object" && entry.kind === "browser" && entry.id === tabId) : undefined
      if (page !== undefined && typeof sidebarRight.focus === "function") {
        sidebarRight.focus(page.id)
        done.focused = String(page.id)
      }
    } catch (error) {
      done.focusError = String(error?.message ?? error)
    }
    return done
  }

  function viewKey(sessionId, viewId) {
    return JSON.stringify([sessionId, viewId])
  }

  /**
   * Aim an already placed tab at one address through the shell's own
   * navigation face. This is the only way a bound tab showing the start page
   * can acquire a guest: the tab exists, but its body has never navigated.
   * @returns true when the shell accepted the target.
   */
  function navigatePlacedTab(sessionId, tabId, address) {
    try {
      if (typeof sidebarRight.navigateTabIn === "function") {
        return sidebarRight.navigateTabIn(sessionId, tabId, { params: { url: address } }) === true
      }
      const tab = Array.from(sidebarRight.tabsIn(sessionId)).find(tab => tab.id === tabId && tab.kind === "browser")
      if (typeof tab?.contentId === "string" && typeof sidebarRight.tabDomain?.navigate === "function") {
        sidebarRight.tabDomain.navigate(sessionId, tabId, { address: tab.contentId, params: { url: address } })
        return true
      }
    } catch (error) {
      return false
    }
    return false
  }

  /** Bind each logical view to one native tab; URLs can change without changing that identity. */
  function openViewPanel(sessionId, address, viewId, guestId, createOnly = false) {
    const key = viewKey(sessionId, viewId)
    const switched = claimConversation(sessionId)
    let tabs
    try { tabs = Array.from(sidebarRight.tabsIn(sessionId)) }
    catch { return { ok: false, reason: "the shell cannot list this conversation's tabs", panel: false, guestId: null, ...switched ? { switched: true } : {} } }
    const browsers = tabs.filter(tab => tab !== null && typeof tab === "object" && tab.kind === "browser" && typeof tab.id === "string")
    const allowed = new Set(browsers.map(tab => tab.id))
    const roots = panelRootsFor(sessionId)
    const owned = new Set(Array.from(pendingTabs.entries())
      .filter(([otherKey, binding]) => otherKey !== key && binding.sessionId === sessionId)
      .map(([, binding]) => binding.id))
    let binding = pendingTabs.get(key)
    if (binding !== undefined && !allowed.has(binding.id)) {
      // A missing store while the conversation mounts is temporary. Keep its identity until the
      // store is readable again; a nonempty store proves that the original tab actually closed.
      if (tabs.length === 0 && onScreenSession() !== sessionId) {
        return { ok: false, reason: "this conversation's sidebar is not mounted", panel: false, guestId: null, ...switched ? { switched: true } : {} }
      }
      return { ok: false, code: "BROWSER_GUEST_CLOSED", reason: "the native tab for this browser view was closed; close or reset the view before retrying", panel: true, guestId: null }
    }
    const guests = guestsInPanel(sessionId)
    const hasNativeGuest = nativeViews() !== undefined && typeof guestId === "string"
    const hasCachedGuest = (Number.isInteger(guestId) && guestId > 0) || hasNativeGuest
    if (!createOnly && binding === undefined && hasNativeGuest) {
      const cached = browsers.find(tab => initializationReader?.current({ sessionId, tabId: tab.id })?.guestId === guestId)
      if (cached === undefined || owned.has(cached.id)) return { ok: false, code: "BROWSER_GUEST_CLOSED", reason: "the native guest is not in this conversation", panel: true, guestId: null }
      binding = { sessionId, id: cached.id, url: address, scoped: true }
    }
    if (!createOnly && binding === undefined && hasCachedGuest) {
      const cached = guests.find(view => view.getWebContentsId() === guestId)
      if (cached !== undefined) {
        const id = tabIdOfElement(cached, allowed, roots)
        if (id === null || owned.has(id)) {
          return { ok: false, reason: "the requested guest cannot be assigned to this browser view", panel: true, guestId: null }
        }
        binding = { sessionId, id, url: address, scoped: true }
      }
      if (binding === undefined) return { ok: false, code: "BROWSER_GUEST_CLOSED", reason: "the native guest for this browser view is gone", panel: true, guestId: null }
    }
    if (!createOnly && binding === undefined && !hasCachedGuest) {
      // Adopt only an unclaimed guest whose native tab can be proved. Multiple visible guests
      // are ambiguous (split panes); creating a tab is safer than choosing by list order.
      const candidates = guests.map(view => ({ view, id: tabIdOfElement(view, allowed, roots) }))
        .filter(candidate => candidate.id !== null && !owned.has(candidate.id))
      const drawn = candidates.filter(({ view }) => {
        const rect = view.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
      const candidate = drawn.length === 1 ? drawn[0] : candidates.length === 1 ? candidates[0] : undefined
      if (candidate !== undefined) binding = { sessionId, id: candidate.id, url: address, scoped: true }
    }
    const placeTab = (url) => {
      // The Web panel serves pages through the same-origin guest proxy; it needs to know which
      // conversation the tab belongs to so a quote can be handed back to the right draft.
      try { globalThis.__dshSidebarSessionId = sessionId } catch { /* non-writable global */ }
      const before = new Set(tabs.map(tab => tab.id))
      try {
        if (nativeViews() !== undefined
          && typeof sidebarRight.openReservedTab === "function") {
          const id = globalThis.crypto.randomUUID()
          if (!sidebarRight.openReservedTab(sessionId, "browser", id)) return { ok: false, reason: "the shell refused this browser tab reservation" }
          if (url && !navigatePlacedTab(sessionId, id, url)) {
            sidebarRight.closeIn?.(sessionId, id)
            return { ok: false, reason: "the shell refused this browser tab navigation" }
          }
        } else sidebarRight.openTabIn(sessionId, "browser", url ? { params: { url } } : {})
      }
      catch (error) { return { ok: false, reason: String(error?.message ?? error) } }
      let placed
      try { placed = Array.from(sidebarRight.tabsIn(sessionId)) }
      catch { placed = [] }
      const added = placed.filter(tab => tab !== null && typeof tab === "object" && tab.kind === "browser"
        && typeof tab.id === "string" && !before.has(tab.id) && !owned.has(tab.id))
      if (added.length !== 1) {
        return { ok: false, reason: placed.length === 0 ? "this conversation's sidebar is not mounted" : "the shell did not identify a new browser tab for this view" }
      }
      return { ok: true, id: added[0].id }
    }
    let created = false
    if (binding === undefined) {
      const placed = placeTab(address)
      if (!placed.ok) {
        return { ok: false, reason: placed.reason, panel: roots === undefined ? tabStripFor(sessionId) !== null : roots.length > 0, guestId: null, ...switched ? { switched: true } : {} }
      }
      binding = { sessionId, id: placed.id, url: address, scoped: true }
      created = true
    }
    pendingTabs.set(key, binding)
    const state = guestStateFor(sessionId, binding.id, initializationReader)
    // A bound tab that still shows the start page has no guest to reveal.
    // Revealing it can never produce one, so ask the shell to aim that exact
    // tab at the requested address; the host body turns the new navigation
    // revision into the one real page load. Tabs created above already carry
    // the address as their initial URL and need no second navigation.
    let navigating = false
    if (!created && state.guestId === null && address !== "") {
      navigating = navigatePlacedTab(sessionId, binding.id, address)
      if (!navigating) {
        return {
          ok: false,
          reason: "this DSH shell cannot initialize a bound start-page tab; update DSH and retry",
          panel: state.panel,
          guestId: null,
          tabId: binding.id,
          ...switched ? { switched: true } : {},
        }
      }
    }
    return {
      ok: true,
      created,
      navigating,
      panel: state.panel,
      guestId: state.guestId,
      url: state.url,
      tabId: binding.id,
      ...switched ? { switched: true } : {},
      ...revealPlacedPanel(sessionId, binding.id),
    }
  }

  const api = {
    holdRendering(sessionId, token, deadline = Date.now() + 30_000) {
      if (typeof sessionId !== "string" || !sessionId.startsWith("session-") || typeof token !== "string") return false
      if (!Number.isFinite(deadline) || deadline <= Date.now()) return false
      if (renderingHolds.has(token)) return true
      if (onScreenSession() === sessionId || typeof sidebarRight?.holdRendering !== "function") return false
      const release = sidebarRight.holdRendering(sessionId)
      const timer = setTimeout(() => releaseRendering(token), Math.min(30_000, deadline - Date.now()))
      renderingHolds.set(token, { sessionId, release, timer })
      return true
    },
    releaseRendering,
    isBackgroundRendering(sessionId) {
      return hasRenderingHold(sessionId) && Array.from(document.querySelectorAll("[data-sidebar-right-background-rendering]"))
        .some(element => element.getAttribute("data-sidebar-right-session") === sessionId)
    },
    panelProtocol: 6,
    cancelPanelInitialization(sessionId, viewId, transactionId) {
      const pending = initializing.get(viewKey(sessionId, viewId))
      if (!pending || pending.transactionId !== transactionId) return false
      pending.controller.abort(Object.assign(new Error("sidebar initialization was cancelled"), { code: "BROWSER_NAVIGATION_CANCELLED" }))
      return true
    },
    async initializePanel(sessionId, url, options) {
      const refuse = (code, reason) => ({ ok: false, code, reason, panel: false, guestId: null })
      // A receipt is published by this conversation's panel controller, which only
      // exists once the shell renders that conversation's sidebar body — a hidden
      // surface renders only while a rendering hold is held. Hold it ourselves so a
      // background session's first open mounts its panel instead of hanging on a
      // receipt that could never arrive.
      const selfHold = `init-${options.transactionId ?? viewKey(sessionId, options.viewId)}`
      const selfHeld = onScreenSession() !== sessionId && !api.isBackgroundRendering(sessionId)
        && api.holdRendering(sessionId, selfHold, Number.isFinite(options.deadline) ? options.deadline : Date.now() + 30_000)
      try {
      if (onScreenSession() !== sessionId && !api.isBackgroundRendering(sessionId)) {
        // Opening the tab and binding the sidebar are two steps in the shell, and the binding lands a
        // frame or two later. Waiting for it is not the same as switching conversations — the contract
        // that a tool-driven initialization never changes what the user is looking at still holds; we
        // only give the shell time to catch up before refusing.
        for (let attempt = 0; attempt < 4 && onScreenSession() !== sessionId; attempt += 1)
          await new Promise(resolve => setTimeout(resolve, 250))
        if (onScreenSession() !== sessionId && !api.isBackgroundRendering(sessionId))
          return refuse("panel-not-displayed", `the requested conversation is not displayed (sidebar shows ${String(onScreenSession() ?? "nothing")}, asked for ${sessionId}); select it before opening its browser`)
      }
      const reader = initializationReader
      if (reader === null || typeof reader.wait !== "function") return refuse("panel-initialization-failed", "the browser initialization subscription is unavailable; reload the plugin client")
      const deadline = options.deadline
      if (!Number.isFinite(deadline) || deadline <= Date.now()) return refuse("BROWSER_DOCUMENT_TIMEOUT", "sidebar initialization deadline expired")
      const key = viewKey(sessionId, options.viewId)
      const previous = initializing.get(key)
      const controller = new AbortController()
      const transaction = { controller, transactionId: options.transactionId }
      let placed
      const closeNative = () => {
        if (nativeViews() === undefined || typeof placed?.tabId !== "string") return
        sidebarRight.closeIn?.(sessionId, placed.tabId)
        if (pendingTabs.get(key)?.id === placed.tabId) pendingTabs.delete(key)
      }
      controller.signal.addEventListener("abort", closeNative, { once: true })
      initializing.set(key, transaction)
      previous?.controller.abort(Object.assign(new Error("a newer sidebar initialization was requested"), { code: "panel-navigation-superseded" }))
      const timer = setTimeout(() => controller.abort(Object.assign(new Error("sidebar initialization deadline expired"), { code: "BROWSER_DOCUMENT_TIMEOUT" })), deadline - Date.now())
      try {
        const answer = api.openPanel(sessionId, url, options)
        placed = answer
        if (controller.signal.aborted) { closeNative(); controller.signal.throwIfAborted() }
        if (!answer.ok) return answer
        const rendererNavigation = url !== "" && (answer.created || answer.navigating)
        if (!rendererNavigation && answer.guestId !== null) return nativeViews() !== undefined
          ? { ...answer, nativeState: reader.current({ sessionId, tabId: answer.tabId }) } : answer
        if (typeof answer.tabId !== "string") return refuse("panel-initialization-failed", "the shell did not acknowledge its native tab identity")
        const receipt = await reader.wait({ sessionId, tabId: answer.tabId, url }, controller.signal)
        controller.signal.throwIfAborted()
        const state = api.panelGuest(sessionId, answer.tabId, options)
        const observed = reader.current({ sessionId, tabId: answer.tabId })
        if (state.guestId === null || String(state.guestId) !== receipt.guestId || observed?.guestId !== receipt.guestId) {
          return refuse("panel-initialization-failed", "the mounted native guest did not acknowledge its initialization identity")
        }
        return { ...answer, ...state, url: observed.url, initialization: receipt, rendererNavigation,
          ...observed.generation === undefined ? {} : { nativeState: observed } }
      } catch (error) {
        closeNative()
        return refuse(error?.code ?? "panel-initialization-failed", String(error?.message ?? error))
      } finally {
        clearTimeout(timer)
        controller.signal.removeEventListener("abort", closeNative)
        if (initializing.get(key) === transaction) initializing.delete(key)
      }
      } finally {
        if (selfHeld) releaseRendering(selfHold)
      }
    },
    get initializationProtocol() { return initializationReader?.protocolVersion ?? 0 },
    get companionMethods() {
      if (sidebarRight === null) return []
      return ["nativeSlot", "openReservedTab", "navigateTabIn", "closeIn", "holdRendering"]
        .filter(name => typeof sidebarRight[name] === "function")
        .sort()
    },
    panelInitialization(sessionId, tabId, url, requestId) {
      if (initializationReader === null || typeof sessionId !== "string" || !sessionId.startsWith("session-")
        || typeof tabId !== "string" || typeof url !== "string") return undefined
      const binding = Array.from(pendingTabs.values()).find(value => value.sessionId === sessionId && value.id === tabId)
      if (binding === undefined) return undefined
      return initializationReader.read({ sessionId, tabId, url,
        ...typeof requestId === "string" ? { requestId } : {} })
    },
    /** @returns what happened: an existing guest, a newly opened tab, or a named refusal. */
    openPanel(sessionId, url, options) {
      const wanted = typeof sessionId === "string" ? sessionId : ""
      if (!/^session-/.test(wanted)) {
        return { ok: false, reason: "not a conversation id: " + JSON.stringify(sessionId), panel: false, guestId: null }
      }
      if (sidebarRight === null || typeof sidebarRight.openTabIn !== "function") {
        return { ok: false, reason: "the shell's sidebar service is not available", panel: false, guestId: null }
      }
      const address = url ? String(url) : ""
      if (typeof options?.viewId === "string" && options.viewId !== "") {
        return openViewPanel(wanted, address, options.viewId, options.guestId, options.createOnly === true)
      }
      const pending = pendingTabs.get(wanted)
      const state = guestStateFor(wanted, pending?.url === address && pending.scoped ? pending.id : undefined, initializationReader)
      // Explicit opening also reveals a guest kept mounted in a collapsed or hidden sidebar.
      // Passive panelGuest/panelGuests reads never call either presentation helper.
      const switched = claimConversation(wanted)
      if (state.guestId !== null) {
        const revealed = revealPlacedPanel(wanted, pending?.url === address ? pending.id : undefined)
        return {
          ok: true,
          created: false,
          panel: true,
          guestId: state.guestId,
          url: state.url,
          ...switched ? { switched: true } : {},
          ...revealed,
        }
      }
      // No panel DOM for this conversation means the shell is not DISPLAYING it, and no tab placed
      // here can ever grow a webview: the shell renders one sidebar, for the conversation it shows.
      // Asking the human to click over was the old answer, and it made a working carrier depend on
      // their timing. Ask the shell instead — `openSession` is its own navigation, one call on its
      // own workspace service, no input events — and report `switched` so the caller can retry one
      // render later instead of reporting a dead carrier.
      // A mounted panel is NOT required to place a tab.
      //
      // `openTabIn` acts on the conversation's own surface store, and the sidebar-right service
      // keeps one for every conversation the shell has shown — "reaches any session's store by
      // id … on screen or not". What a DISPLAYED conversation adds is the DOM to read the guest
      // back out of, which is a separate question. So the tab is placed either way, and `tabsIn`
      // (a public method) is what says whether it actually landed: `openTabIn` SILENTLY ignores a
      // conversation whose store was never minted, and a silent no-op must never be reported as
      // success.
      let beforeTabs = []
      try { beforeTabs = Array.from(sidebarRight.tabsIn(wanted)) } catch {}
      const before = beforeTabs.length
      const beforeIds = new Set(beforeTabs.map(tab => tab.id))
      const remembered = pending?.url === address
        ? beforeTabs.find(tab => tab.kind === "browser" && tab.id === pending.id)
        : undefined
      if (remembered === undefined) {
        try {
          sidebarRight.openTabIn(wanted, "browser", address ? { params: { url: address } } : {})
        } catch (error) {
          return { ok: false, reason: String((error && error.message) || error), panel: state.panel, guestId: null }
        }
      }
      let placedTabs = beforeTabs
      try { placedTabs = Array.from(sidebarRight.tabsIn(wanted)) } catch {}
      const placed = placedTabs.length
      const browserTabs = placedTabs.filter(tab => tab !== null && typeof tab === "object" && tab.kind === "browser")
      const added = browserTabs.filter(tab => !beforeIds.has(tab.id))
      const matching = browserTabs.filter(tab => address !== "" && (tab.params?.url === address || tab.url === address))
      // Multiple browser tabs use separate ids. Correlate this placement before revealing it.
      // Older shells deduplicate the browser kind, so their sole browser is unambiguous.
      const page = remembered
        ?? (added.length === 1 ? added[0] : undefined)
        ?? (matching.length === 1 ? matching[0] : undefined)
        ?? (browserTabs.length === 1 ? browserTabs[0] : undefined)
      const scoped = browserTabs.length > 1 || panelRootsFor(wanted) !== undefined
      if (page !== undefined) pendingTabs.set(wanted, { id: page.id, url: address, scoped })
      if (page === undefined && browserTabs.length > 1) {
        return { ok: false, reason: "the shell did not identify which browser tab was placed", panel: state.panel, guestId: null }
      }
      // `openTabIn` DEDUPLICATES, so "the count grew" is the wrong test for "is this
      // conversation's surface mounted".
      //
      // Placing a page kind the conversation already holds leaves the count unchanged — the shell
      // reveals the tab it has. Testing for growth therefore reported a conversation that already
      // held the page as UNMOUNTED, and refused to drive a page that was right there: that is the
      // "it will not reopen what it already opened" behaviour, and it bites hardest on the second
      // open of an address, which is exactly when a human expects a fast answer.
      //
      // A count that started at zero and stayed there is the real signature of a surface the
      // shell has never minted, because that is the only case where `openTabIn` is a silent no-op.
      if (placed <= before && before === 0) {
        // Name what was FOUND, not just what was missing: "no panel" has two very different
        // causes — the shell has mounted no sidebar for this conversation (nothing this side can
        // do), or it writes its session id somewhere this lookup does not read (fixable) — and a
        // refusal that says only "not mounted" cannot tell them apart.
        const strips = Array.from(document.querySelectorAll(LEGACY_TAB_STRIP_SELECTOR))
        return {
          ok: false,
          reason: "this conversation's sidebar is not mounted, so a panel cannot be opened in it",
          panel: state.panel,
          guestId: null,
          ...switched ? { switched: true } : {},
          found: {
            wanted: wanted,
            strips: strips.length,
            owners: strips.slice(0, 8).map(strip => sessionIdOfElement(strip)),
            reactKeys: strips.length === 0 ? [] : Object.keys(strips[0]).filter(key => key.startsWith("__react")).slice(0, 4),
          },
        }
      }
      // Placing is not showing: ask the shell to expand the column and focus that tab, so the
      // body (and with it the `<webview>`) actually gets created. Without this the caller polls
      // a panel that can never answer, which is exactly what "produced no page" used to mean.
      const revealed = revealPlacedPanel(wanted, page?.id)
      return {
        ok: true,
        created: placed > before,
        panel: state.panel,
        guestId: null,
        tabs: placed,
        ...page === undefined || !scoped ? {} : { tabId: String(page.id) },
        ...switched ? { switched: true } : {},
        ...revealed,
      }
    },
    /** Read-only: this conversation's current guest, if it has one. */
    panelGuest(sessionId, tabId, options) {
      if (typeof options?.viewId === "string" && options.viewId !== "") {
        const bound = pendingTabs.get(viewKey(sessionId, options.viewId))
        const intended = typeof tabId === "string" && tabId !== "" ? tabId : bound?.id
        if (intended === undefined || (bound !== undefined && bound.id !== intended)) {
          const roots = panelRootsFor(sessionId)
          return { panel: roots === undefined ? tabStripFor(sessionId) !== null : roots.length > 0, guestId: null, url: "" }
        }
        return guestStateFor(sessionId, intended, initializationReader)
      }
      return guestStateFor(
        typeof sessionId === "string" ? sessionId : "",
        typeof tabId === "string" && tabId !== "" ? tabId : undefined,
        initializationReader,
      )
    },
    /** All guest ids verified inside this conversation, including shell-created popup tabs. */
    panelGuests(sessionId) {
      if (typeof sessionId !== "string" || !/^session-/.test(sessionId)) return []
      return guestsInPanel(sessionId).map(view => view.getWebContentsId())
    },
    /** Close exactly the tab hosting this guest. An unknown shell shape must fail closed. */
    closePanelGuest(sessionId, guestId) {
      const refuse = reason => ({ ok: false, reason, closed: 0 })
      if (typeof sessionId !== "string" || !/^session-/.test(sessionId)) return refuse("a conversation id is required")
      if (typeof guestId === "string" && nativeViews() !== undefined) {
        const tabs = sidebarRight.tabsIn(sessionId)
        // A native tab whose navigation stalls before document-ready still carries its lease on
        // the pending initialization receipt: `current` reports no guestId until the page is
        // ready, so fall back to the receipt the tab is initializing with.
        const leaseOf = tab => {
          const observed = initializationReader?.current({ sessionId, tabId: tab.id })?.guestId
          if (observed !== undefined) return observed
          const pending = Array.from(pendingTabs.values()).find(value => value.sessionId === sessionId && value.id === tab.id)
          const url = typeof pending?.url === "string" && pending.url !== "" ? pending.url
            : typeof tab.url === "string" && tab.url !== "" ? tab.url : tab.params?.url
          return api.panelInitialization(sessionId, tab.id, url)?.guestId
        }
        const tab = tabs.find(tab => tab.kind === "browser" && leaseOf(tab) === guestId)
        if (tab === undefined || typeof sidebarRight.closeIn !== "function") return refuse("the native guest does not belong to this conversation")
        sidebarRight.closeIn(sessionId, tab.id)
        return { ok: true, closed: 1 }
      }
      const view = guestsInPanel(sessionId).find(candidate => candidate.getWebContentsId() === guestId)
      if (view === undefined) return refuse("the guest does not belong to this conversation panel")
      const roots = panelRootsFor(sessionId)
      const containers = roots === undefined ? [tabStripFor(sessionId)].filter(Boolean) : roots
      if (containers.length === 0 || sidebarRight === null || typeof sidebarRight.tabsIn !== "function") {
        return refuse("the shell cannot identify its tabs; refresh or upgrade the browser plugin client")
      }
      let tabs
      try { tabs = sidebarRight.tabsIn(sessionId) } catch { return refuse("the conversation tabs are unavailable") }
      const allowed = new Set(tabs.map(tab => tab.id))
      const id = tabIdOfElement(view, allowed, roots)
      if (id === null) return refuse("the shell does not expose this guest's tab identity; refresh or upgrade the desktop")
      // rc.5's scoped controller runs registered cleanup and removes the shell tab as one action.
      if (typeof sidebarRight.closeIn === "function") {
        try {
          sidebarRight.closeIn(sessionId, id)
          if (sidebarRight.tabsIn(sessionId).some(tab => tab.id === id)) return refuse("the shell did not remove the requested conversation tab")
          return { ok: true, closed: 1 }
        } catch (error) { return refuse("the shell could not close the conversation tab: " + String(error?.message ?? error)) }
      }
      const headers = Array.from(new Set(containers.flatMap(container => Array.from(container.querySelectorAll("[role=tab]")))))
        .filter(tab => tabIdOfElement(tab, allowed, roots) === id)
      if (headers.length !== 1) return refuse("the shell does not expose one matching tab control; refresh or upgrade the desktop")
      const buttons = Array.from(headers[0].querySelectorAll("button"))
        .filter(button => /关闭|close/i.test((button.getAttribute("aria-label") || "") + " " + (button.getAttribute("title") || "")))
      if (buttons.length !== 1) return refuse("the shell does not expose one matching close control; refresh or upgrade the desktop")
      buttons[0].click()
      return { ok: true, closed: 1 }
    },
  }
  ctx.effect(() => {
    stopActiveOpenRequestPolling?.()
    const stopPolling = startOpenRequestPolling()
    stopActiveOpenRequestPolling = stopPolling
    globalThis.__dshBuiltinBrowser = api
    return () => {
      stopPolling()
      for (const transaction of initializing.values()) transaction.controller.abort(new Error("the panel service was disposed"))
      initializing.clear()
      releaseAllRendering()
      if (globalThis.__dshBuiltinBrowser === api) delete globalThis.__dshBuiltinBrowser
    }
  }, "dsh-builtin-browser: conversation panel service")
}
