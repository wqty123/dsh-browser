import { AUTOMATIC_MAINTENANCE_ROUTE, BRIDGE_STATUS_ROUTE, PREVIEW_ROUTE, PREVIEW_SESSIONS_ROUTE } from '../../../assets/browser-policy.mjs'

export function createWatchPanel({ getTranslate, setRefreshWatchEntry, setRefreshWatchLabels }) {
  const translate = key => getTranslate()(key)
/**
 * The live-view panel: one frame at a time, for an operator who is not sitting at this machine.
 *
 * A plain floating layer rather than a slot registration, deliberately. The host's layout has no
 * stable slot for "an extra surface over the conversation", and inventing one would tie this
 * panel to a layout that changes; a fixed layer works in every layout including a phone. It is
 * also entirely inert until the host turns `remoteView.enabled` on, which the sessions probe
 * reports.
 *
 * Pulls one frame per request and waits for it to paint before asking for the next, so a slow
 * link shows fewer frames instead of queueing them. Nothing here retries in a tight loop: a
 * refusal or a 503 moves the panel to a paused state, and it resumes on the next user action.
 * @param ctx - the plugin context, for the disposal hook.
 */
function installWatchPanel(ctx) {
  if (typeof document === "undefined") return
  const SESSIONS = PREVIEW_SESSIONS_ROUTE
  const FRAME = PREVIEW_ROUTE
  const MIN_INTERVAL_MS = 500

  // Built element by element and referenced directly, never through innerHTML + querySelector.
  // Two reasons: the host's test sandbox provides a minimal `createElement`, and re-parsing markup
  // to find elements this code just made is work without a purpose.
  const make = (tag, className, text) => {
    const node = document.createElement(tag)
    if (className !== undefined) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  const layer = make("div", "dsh-bw-watch")
  layer.setAttribute("data-dsh-bw-watch", "")

  const openButton = make("button", "dsh-bw-watch-open")
  openButton.setAttribute("type", "button")
  const dot = make("span", "dsh-bw-watch-dot")
  const openLabel = make("span", "dsh-bw-watch-label")
  openButton.appendChild(dot)
  openButton.appendChild(openLabel)

  const panel = make("section", "dsh-bw-watch-panel")
  panel.hidden = true

  const head = make("header", "dsh-bw-watch-head")
  const title = make("span", "dsh-bw-watch-title")
  const state = make("span", "dsh-bw-watch-state")
  /** Only visible when the host reports more than one session to watch. */
  const sessionSelect = make("select", "dsh-bw-watch-session")
  sessionSelect.hidden = true
  const closeButton = make("button", "dsh-bw-watch-close", "×")
  closeButton.setAttribute("type", "button")
  head.appendChild(title)
  head.appendChild(sessionSelect)
  head.appendChild(state)
  head.appendChild(closeButton)

  const stage = make("div", "dsh-bw-watch-stage")
  const img = make("img", "dsh-bw-watch-img")
  img.hidden = true
  const note = make("p", "dsh-bw-watch-note")
  stage.appendChild(img)
  stage.appendChild(note)

  const foot = make("footer", "dsh-bw-watch-foot")
  const readonlyLabel = make("span", "dsh-bw-watch-readonly")
  const stopButton = make("button", "dsh-bw-watch-stop")
  stopButton.setAttribute("type", "button")
  foot.appendChild(readonlyLabel)
  foot.appendChild(stopButton)

  panel.appendChild(head)
  panel.appendChild(stage)
  panel.appendChild(foot)
  layer.appendChild(openButton)
  layer.appendChild(panel)
  // Deliberately NOT appended here. The entry is mounted only when the host reports that watching
  // is on — reported as issue #40: with the feature off, the button still sat on every page and
  // the bridge-status request fired at startup, so a setting nobody turned on produced a permanent
  // control and a permanent diagnostic call.

  /** Localized text, falling back to the key so a missing entry is visible rather than blank. */
  // Localized text.
  //
  // The try/catch that used to sit here was dead code, as Mzy123l pointed out on #40: the locale
  // service does not throw on a missing entry — it returns the key. So a miss shows the key, which
  // is diagnostic, and an empty answer is the only case worth substituting.
  const say = key => {
    const text = translate(key)
    return typeof text === "string" && text !== "" ? text : key
  }

  /**
   * Apply the current locale to every static label.
   *
   * Called at mount, after a locale change, and again once the dictionaries are bound. The panel
   * used to set these exactly once, inside `apply()`, *before* `locale.register` had run — so the
   * shipped build showed `watch.title` as its title and the key was never replaced (issue #40).
   */
  const relabel = () => {
    openLabel.textContent = say("watch.open")
    title.textContent = say("watch.title")
    readonlyLabel.textContent = say("watch.readOnly")
    stopButton.textContent = say("watch.stop")
    openButton.title = say("watch.open")
    sessionSelect.title = say("watch.session")
    sessionSelect.setAttribute("aria-label", say("watch.session"))
  }
  relabel()
  // A runtime language switch must reach labels that are already on screen. `subscribe` fires on
  // every locale snapshot change — a switch, and also a late dictionary registration — which is
  // exactly the set of moments these four strings can go stale.
  setRefreshWatchLabels(() => { relabel() })

  let mounted = false
  /** Put the entry on the page. Idempotent, so a second enable cannot stack copies. */
  const mount = () => {
    if (mounted) return
    mounted = true
    document.body.appendChild(layer)
    relabel()
  }
  /** Take it off again — the host turned the feature off after it had been on. */
  const unmount = () => {
    if (!mounted) return
    mounted = false
    layer.remove()
  }

  /**
   * One running view. `generation` is the identity of a single watching run: a stop, a session
   * switch and a reopen all advance it, so a request already in flight can never paint into the
   * new run or resurrect a second scheduling chain.
   */
  const view = {
    session: undefined, timer: undefined, running: false, lastAt: 0, objectUrl: undefined,
    generation: 0, controller: undefined,
  }
  /** Guards the async probe: two clicks in the same tick must not both reach start(). */
  let starting = false

  const setState = text => { state.textContent = text }
  const showNote = text => {
    note.textContent = text
    note.hidden = false
    img.hidden = true
  }
  /** Release the previous frame. A viewer that keeps every frame is a memory leak in a phone browser. */
  const dropFrame = () => {
    if (view.objectUrl !== undefined) {
      URL.revokeObjectURL(view.objectUrl)
      view.objectUrl = undefined
    }
  }
  /** End one generation: cancel its request, timer and frame, without touching the panel chrome. */
  const cancelLoop = () => {
    view.running = false
    view.generation += 1
    if (view.controller !== undefined) {
      try { view.controller.abort() } catch { /* an already settled controller is harmless */ }
      view.controller = undefined
    }
    if (view.timer !== undefined) { clearTimeout(view.timer); view.timer = undefined }
    dropFrame()
    img.removeAttribute("src")
    img.hidden = true
  }
  const stop = () => {
    cancelLoop()
    setState(say("watch.stopped"))
    showNote(say("watch.stopped"))
    panel.hidden = true
  }

  /** Ask which sessions exist; returns whether watching is enabled at all. */
  const probe = async () => {
    try {
      const response = await fetch(SESSIONS, { headers: { accept: "application/json" } })
      if (!response.ok) return { enabled: false, sessions: [] }
      const data = await response.json()
      return { enabled: data?.enabled === true, sessions: Array.isArray(data?.sessions) ? data.sessions : [] }
    } catch {
      return { enabled: false, sessions: [] }
    }
  }

  /** Show the sessions the host handed out, so a later-created one can actually be chosen. */
  const fillSessions = sessions => {
    // Clearing via innerHTML is the one exception to "build element by element": it removes
    // options, it does not parse markup, and a stale option list would keep a dead session on screen.
    sessionSelect.innerHTML = ""
    for (let index = 0; index < sessions.length; index += 1) {
      const id = String(sessions[index])
      const option = make("option")
      option.setAttribute("value", id)
      const short = id.length > 24 ? `${id.slice(0, 15)}…${id.slice(-6)}` : id
      option.textContent = `#${index + 1} ${short}`
      sessionSelect.appendChild(option)
    }
    sessionSelect.hidden = sessions.length < 2
  }

  /**
   * Pull frames until stopped. One request in flight at a time, and the next one is scheduled only
   * after the current image has painted — that is what makes a slow link degrade into fewer
   * frames rather than a growing queue. `gen` is captured once per run and re-checked after every
   * await: a frame belonging to a superseded run is dropped instead of painted.
   */
  const pump = async gen => {
    if (!view.running || gen !== view.generation) return
    if (document.visibilityState === "hidden") {
      // The design's rule: a hidden panel stops pulling immediately. Resuming is the user's
      // action, not a timer's.
      setState(say("watch.paused"))
      showNote(say("watch.paused"))
      view.timer = setTimeout(() => pump(gen), MIN_INTERVAL_MS * 4)
      return
    }
    const waited = Date.now() - view.lastAt
    if (waited < MIN_INTERVAL_MS) {
      view.timer = setTimeout(() => pump(gen), MIN_INTERVAL_MS - waited)
      return
    }
    view.lastAt = Date.now()
    let nextDelay = MIN_INTERVAL_MS
    const controller = view.controller
    try {
      const url = `${FRAME}?session=${encodeURIComponent(String(view.session))}`
      const init = { headers: { accept: "image/jpeg" } }
      if (controller !== undefined) init.signal = controller.signal
      const response = await fetch(url, init)
      if (!view.running || gen !== view.generation) return
      if (!response.ok) {
        const body = await response.json().catch(() => undefined)
        if (!view.running || gen !== view.generation) return
        setState(say("watch.paused"))
        showNote(body?.error === "remote-view-disabled"
          ? say("watch.disabled")
          : body?.error === "no-such-session"
            ? say("watch.noPage")
            : say("watch.paused"))
        // Slower polling while paused: a paused view must not turn into a hot loop.
        nextDelay = MIN_INTERVAL_MS * 4
      } else {
        const blob = await response.blob()
        if (!view.running || gen !== view.generation) return
        const painted = new Promise(resolve => {
          img.onload = () => resolve()
          img.onerror = () => resolve()
        })
        dropFrame()
        view.objectUrl = URL.createObjectURL(blob)
        img.src = view.objectUrl
        img.hidden = false
        note.hidden = true
        await painted
        if (!view.running || gen !== view.generation) return
        setState(say("watch.live"))
      }
    } catch {
      if (!view.running || gen !== view.generation) return
      setState(say("watch.disconnected"))
      showNote(say("watch.disconnected"))
      nextDelay = MIN_INTERVAL_MS * 4
    }
    if (view.running && gen === view.generation) view.timer = setTimeout(() => pump(gen), nextDelay)
  }

  const start = async session => {
    cancelLoop()
    view.session = session
    view.running = true
    view.lastAt = 0
    view.controller = typeof AbortController === "function" ? new AbortController() : undefined
    const gen = view.generation
    panel.hidden = false
    setState(say("watch.connecting"))
    showNote(say("watch.connecting"))
    await pump(gen)
  }

  /**
   * The session a viewer most likely means when the host cannot name the current conversation:
   * the newest session it created, rather than always the first entry of the map.
   */
  const preferredSession = sessions => sessions[sessions.length - 1]

  openButton.addEventListener("click", () => {
    void (async () => {
      if (view.running || starting) return
      starting = true
      try {
        const found = await probe()
        if (!found.enabled) { showNote(say("watch.disabled")); panel.hidden = false; return }
        if (found.sessions.length === 0) { showNote(say("watch.noPage")); panel.hidden = false; return }
        fillSessions(found.sessions)
        sessionSelect.value = String(preferredSession(found.sessions))
        const chosen = sessionSelect.value
        // Release before start(): the first frame may take a long time (or never arrive), and
        // holding the guard until then would also block a legitimate stop-then-reopen.
        // There is no await between here and start(), whose synchronous part sets view.running.
        starting = false
        await start(chosen)
      } finally { starting = false }
    })()
  })
  // Switching sessions replaces the run; it never adds a second loop alongside the live one.
  sessionSelect.addEventListener("change", () => {
    if (!view.running) return
    const chosen = sessionSelect.value
    if (typeof chosen === "string" && chosen !== "") void start(chosen)
  })
  closeButton.addEventListener("click", stop)
  stopButton.addEventListener("click", stop)
  // A panel hidden by a closed button must not keep pulling frames.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && view.running) {
      if (view.timer !== undefined) { clearTimeout(view.timer); view.timer = undefined }
      const gen = view.generation
      view.timer = setTimeout(() => pump(gen), MIN_INTERVAL_MS)
    }
  })

  let bridgePoll
  ctx.effect(() => () => {
    if (bridgePoll !== undefined) { clearTimeout(bridgePoll); bridgePoll = undefined }
    stop()
    unmount()
    setRefreshWatchEntry(() => {})
    setRefreshWatchLabels(() => {})
  }, "dsh-builtin-browser: live view panel")

  /**
   * Report the sidebar bridge's install state next to the entry button.
   *
   * A missing bridge used to be a log line and nothing else, so a user on `channel: sidebar` saw
   * "another window opened again" with no way to connect that to the actual cause (issue #36).
   * The reading comes from the install tree, so it is true even before anything has been watched.
   *
   * The repair command is shown, never run: a page that could decide to close the desktop shell
   * would be a worse problem than the one this line solves.
   */
  const showBridgeStatus = async () => {
    // Re-entry clears a notice from the last check: a bridge that came back since then must not
    // leave its "maintenance was interrupted" line on screen (the notice outlived a successful
    // retry before this). A failed read keeps the notice — and re-arms the poll — instead of
    // hiding the retry instructions the moment a restart takes Desktop's routes offline.
    const wasPolling = bridgePoll !== undefined
    if (wasPolling) { clearTimeout(bridgePoll); bridgePoll = undefined }
    let status
    try {
      const response = await fetch(BRIDGE_STATUS_ROUTE, { headers: { accept: "application/json" } })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      status = data?.bridge
    } catch {
      if (wasPolling) bridgePoll = setTimeout(() => { void showBridgeStatus() }, 6000)
      return
    }
    if (status === undefined) {
      if (wasPolling) bridgePoll = setTimeout(() => { void showBridgeStatus() }, 6000)
      return
    }
    panel.querySelector(".dsh-bw-watch-bridge")?.remove()
    // Only the two states a user can act on: an installed bridge needs no notice, and a host
    // without a desktop install has nothing to repair here.
    if (status.state === "installed" || status.present !== true) return
    // A maintenance job the user never saw finish is the silent half-install: say it needs a
    // retry, not only that the bridge is absent. A job still running re-checks instead — its
    // completion is what removes this notice.
    let retryable = false
    let active = false
    try {
      const response = await fetch(AUTOMATIC_MAINTENANCE_ROUTE, { headers: { accept: "application/json" } })
      if (response.ok) {
        const job = await response.json()
        retryable = job?.retryable === true
        active = ["armed", "closing", "installing", "restarting", "verifying"].includes(job?.job?.phase)
      }
    } catch { /* no maintenance answer keeps the plain banner */ }
    const notice = make("div", "dsh-bw-watch-bridge")
    const line = make("div", "dsh-bw-watch-bridge-line",
      status.state === "stale" ? say("watch.bridgeStale") : say("watch.bridgeMissing"))
    notice.appendChild(line)
    if (retryable) notice.appendChild(make("div", "dsh-bw-watch-bridge-line", say("watch.bridgeRetry")))
    if (typeof status.command === "string" && status.command !== "" && typeof window.dshDesktop?.mainExtensions?.status !== "function") {
      const code = make("code", "dsh-bw-watch-bridge-cmd", status.command)
      notice.appendChild(code)
    }
    panel.insertBefore(notice, panel.firstChild)
    // A running retry re-checks quickly; a cancelled one slowly — the retry can come from the
    // settings dialog while this panel is open, and only a re-check removes the notice on success.
    if (active || retryable) bridgePoll = setTimeout(() => { void showBridgeStatus() }, active ? 3000 : 6000)
  }

  /**
   * Mount the entry only if the host says viewing is enabled, and only then ask about the bridge.
   *
   * Both halves are the point of the ordering: the probe answers "is this feature on", and the
   * bridge-status request is a diagnostic for a feature that is on. Issuing it for a feature that
   * is off is what the review called a default entry manufacturing a call (issue #40).
   *
   * A host that does not serve the sessions endpoint answers `enabled: false`, so the fallback is
   * "no entry" rather than "an entry that cannot work".
   */
  const mountIfEnabled = async () => {
    const found = await probe()
    if (!found.enabled) {
      // Turning the feature off must also stop what it started: a running stream outliving its own
      // switch is the sort of state that looks like a ghost later.
      stop()
      unmount()
      return
    }
    mount()
    await showBridgeStatus()
  }
  // The settings switch calls this after writing `remoteView.enabled` (issue #46): no page reload,
  // which is the difference between usable and useless on a phone.
  setRefreshWatchEntry(() => { void mountIfEnabled() })
  void mountIfEnabled()
}

  return { installWatchPanel }
}
