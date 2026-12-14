import { compatUserAction } from '../../compat/user-actions.ts'
import {
  AUTOMATIC_MAINTENANCE_ROUTE,
  COMPAT_REPORT_ROUTE,
  COOKIE_STATUS_ROUTE,
  CREDENTIALS_ROUTE,
  HOST_PATCH_ROUTE,
  REFERENCE_DELIVERY_REMOVE_ROUTE,
  REFERENCE_EXPORT_ROUTE,
  REFERENCE_IMPORT_ROUTE,
  REFERENCE_INSERT_ROUTE,
  REFERENCE_LIST_ROUTE,
  REFERENCE_REVEAL_ROUTE,
  RUNTIME_PROVISION_ROUTE,
  RUNTIME_STATUS_ROUTE,
  SETTINGS_ROUTE,
} from '../../../assets/browser-policy.mjs'

export function createPanelControls({
  h,
  useCallback,
  useEffect,
  useRef,
  useState,
  useLocaleVersion,
  getTranslate,
  getCurrentLocale,
  callSettings,
  requestExtensionSetup,
  styles,
}) {
  const translateNow = key => getTranslate()(key)
  const ROUTE = SETTINGS_ROUTE
function Dropdown(props) {
  const [open, setOpen] = useState(false)
  // Index the keyboard has moved to; -1 means "the selected value, unless the user moved".
  const [active, setActive] = useState(-1)
  const rootRef = useRef(null)
  const buttonRef = useRef(null)

  const selected = props.options.findIndex(option => option.value === props.value)
  const current = props.options[selected] ?? props.options[0]

  useEffect(() => {
    if (!open) return undefined
    const away = event => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target)) setOpen(false)
    }
    document.addEventListener("mousedown", away)
    return () => document.removeEventListener("mousedown", away)
  }, [open])

  const commit = index => {
    const option = props.options[index]
    if (option === undefined) return
    setOpen(false)
    setActive(-1)
    buttonRef.current?.focus()
    if (option.value !== props.value) props.onChange(option.value)
  }

  const onKeyDown = event => {
    if (event.key === "Escape") {
      if (open) { event.preventDefault(); setOpen(false); buttonRef.current?.focus() }
      return
    }
    if (!open && (event.key === "Enter" || event.key === " " || event.key === "ArrowDown")) {
      event.preventDefault()
      setOpen(true)
      setActive(selected >= 0 ? selected : 0)
      return
    }
    if (!open) return
    const last = props.options.length - 1
    if (event.key === "ArrowDown") { event.preventDefault(); setActive(a => Math.min(last, (a < 0 ? selected : a) + 1)) }
    else if (event.key === "ArrowUp") { event.preventDefault(); setActive(a => Math.max(0, (a < 0 ? selected : a) - 1)) }
    else if (event.key === "Home") { event.preventDefault(); setActive(0) }
    else if (event.key === "End") { event.preventDefault(); setActive(last) }
    else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); commit(active < 0 ? selected : active) }
  }

  return h("div", { key: "s", className: "dsh-bb-dd", ref: rootRef }, [
    h("button", {
      key: "b",
      type: "button",
      ref: buttonRef,
      className: "dsh-bb-dd-btn",
      "aria-label": props.label + ": " + (current?.label ?? ""),
      disabled: props.disabled,
      "aria-haspopup": "listbox",
      "aria-expanded": open ? "true" : "false",
      onBlur: event => {
        if (!rootRef.current?.contains(event.relatedTarget)) setOpen(false)
      },
      onClick: () => { setOpen(o => !o); setActive(-1) },
      onKeyDown,
    }, [
      h("span", { key: "v" }, current === undefined ? "" : current.label),
      h("span", { key: "c", className: "dsh-bb-dd-caret", "aria-hidden": "true" }, h("svg", { width: 12, height: 12, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" }, h("path", { d: "M4 6l4 4 4-4" }))),
    ]),
    open ? h("div", {
      key: "l",
      className: "dsh-bb-dd-list",
      role: "listbox",
      "aria-label": props.label,
    }, props.options.map((option, index) => h("button", {
      key: option.value,
      type: "button",
      className: "dsh-bb-dd-opt",
      role: "option",
      tabIndex: -1,
      "aria-selected": option.value === props.value ? "true" : "false",
      onMouseDown: event => event.preventDefault(),
      "data-active": index === active ? "true" : "false",
      onMouseEnter: () => setActive(index),
      onClick: () => commit(index),
    }, option.label))) : null,
  ])
}

/** One boolean switch bound to a settings path. */
function Toggle(props) {
  const t = translateNow
  return h("label", { style: styles.row, className: "dsh-bb-row dsh-bb-toggle" }, [
    h("span", { key: "l", style: styles.label }, [
      h("span", { key: "t" }, t(props.labelKey)),
      props.hintKey ? h("span", { key: "h", style: styles.hint }, t(props.hintKey)) : null,
    ]),
    h("input", {
      key: "i",
      type: "checkbox",
      className: "dsh-bb-switch",
      role: "switch",
      "aria-label": t(props.labelKey),
      checked: props.checked,
      disabled: props.busy,
      onChange: event => props.onChange(event.target.checked),
    }),
  ])
}

/**
 * Re-render this component when the interface language changes at run time.
 *
 * `translate` is a module-level binding that `apply()` re-binds on every locale snapshot, but
 * React has no idea that happened: every label rendered so far keeps the language it was rendered
 * in, which is exactly the defect the watch panel hit (#40) and the one commit `666cbff` fixed for
 * that panel's DOM. The settings section is rendered by React, so it needs the notification rather
 * than a text pass.
 */
const hostPatchNoticeEvent = "dsh-builtin-browser:host-patch-notice"
function readHostPatchNotice() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(hostPatchNoticeEvent))
    return saved?.page === performance.timeOrigin ? saved.key : ""
  } catch { return "" /* Storage may be unavailable. */ }
}
function publishHostPatchNotice(key) {
  try { sessionStorage.setItem(hostPatchNoticeEvent, JSON.stringify({ page: performance.timeOrigin, key })) }
  catch { /* An open panel can still show the result without storage. */ }
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(hostPatchNoticeEvent, { detail: key }))
}

function HostPatchControls() {
  useLocaleVersion()
  const t = translateNow
  const [state, setState] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState(readHostPatchNotice)
  const alive = useRef(true)
  const pending = useRef(false)
  useEffect(() => {
    if (typeof window === "undefined") return
    const target = window
    const update = event => setNotice(event.detail)
    target.addEventListener(hostPatchNoticeEvent, update)
    return () => target.removeEventListener(hostPatchNoticeEvent, update)
  }, [])
  useEffect(() => {
    alive.current = true
    void fetch(HOST_PATCH_ROUTE, { headers: { accept: "application/json" } })
      .then(async response => {
        if (response.status === 404) return
        const data = await response.json()
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
        if (alive.current && (data.hostPatch?.surface === "web" || data.hostPatch?.surface === "tauri")) setState(data.hostPatch)
      }).catch(failure => { if (alive.current) setError(String(failure)) })
    return () => { alive.current = false }
  }, [])
  const change = async action => {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError(""); setNotice(""); publishHostPatchNotice("")
    try {
      const response = await fetch(HOST_PATCH_ROUTE, {
        method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ action }),
      })
      const data = await response.json()
      if (alive.current && data.hostPatch) setState(data.hostPatch)
      if (!response.ok || data.ok !== true) throw new Error(data.error || data.hostPatch?.reason || `HTTP ${response.status}`)
      const noticeKey = data.hostPatch.surface === "tauri" ? "hostPatch.restartTauri" : data.hostPatch.restartRequired ? "hostPatch.restart" : "hostPatch.reload"
      publishHostPatchNotice(noticeKey)
      if (alive.current) setNotice(noticeKey)
    } catch (failure) { if (alive.current) setError(String(failure)) }
    finally { pending.current = false; if (alive.current) setBusy(false) }
  }
  if (state === null && error === "") return null
  // The host says whether this line needs a patch at all (its spec carries `native`). A host that
  // already supports the feature keeps the section out; older lines still get one action.
  if (state?.needed === false) return null
  // One row, one action. Nothing actionable and nothing wrong means this host needs no patch at
  // all, so the whole section stays out of the panel instead of offering a no-op install.
  const status = String(state?.status ?? "")
  const applied = status === "applied"
  const broken = /mismatch|unsupported|failed/u.test(status)
  const actionable = applied ? state?.canRestore === true : state?.canInstall === true
  const action = applied ? "restore" : "install"
  const actionKey = applied ? "hostPatch.uninstall" : broken ? "hostPatch.reinstall" : "hostPatch.install"
  return h("div", { key: "web-host-patch", style: styles.group }, [
    h("div", { key: "row", className: "dsh-bb-row", style: styles.row }, [
      h("span", { key: "title", role: "status" }, t(state?.surface === "tauri" ? "readiness.hostPatch.tauri" : "readiness.hostPatch") + (state ? ": " + t((state.surface === "tauri" && applied ? "readiness.hostPatch.tauri." : "readiness.hostPatch.") + status.replaceAll(" ", "-")) : "")),
      h("button", { key: "action", type: "button", style: styles.button, disabled: busy || state === null || !actionable, onClick: () => change(action) }, t(busy ? "hostPatch.working" : actionKey)),
    ]),
    state?.reason ? h("p", { key: "reason", style: styles.hint }, state.reason) : null,
    notice ? h("p", { key: "notice", role: "status", style: styles.hint }, t(notice)) : null,
    error ? h("p", { key: "error", role: "alert", style: styles.error }, error) : null,
  ])
}

function Readiness({ channel, systemProfile = "plugin", experimental = false } = {}) {
  useLocaleVersion()
  const t = translateNow
  const [runtime, setRuntime] = useState(null)
  const [error, setError] = useState("")
  const [unsupported, setUnsupported] = useState(false)
  const [busy, setBusy] = useState(false)
  const [bridgeBusy, setBridgeBusy] = useState(null)
  const [bridgeJob, setBridgeJob] = useState(null)
  const [bridgeRetryable, setBridgeRetryable] = useState(false)
  const [bridgePollVersion, setBridgePollVersion] = useState(0)
  const [bridgeError, setBridgeError] = useState(null)
  const [extensionMessage, setExtensionMessage] = useState('')
  const bridgePending = useRef(false)
  const bridgeSubmitting = useRef(false)
  const bridgeJobId = useRef(null)
  const alive = useRef(true)

  const read = useCallback(async (refresh = false) => {
    try {
      const response = await fetch(refresh ? `${RUNTIME_STATUS_ROUTE}?refresh=1` : RUNTIME_STATUS_ROUTE, { headers: { accept: "application/json" } })
      // A host that predates this route answers 404, and that is a version skew rather than a
      // fault: after an update the client bundle is read at request time while the host's code is
      // what started with the process. Rendering "could not read readiness: HTTP 404" at a user who
      // simply has not restarted yet would be reporting the skew as their problem — so the section
      // stays out of the way, exactly like a document with no `actions` section.
      if (response.status === 404) {
        if (alive.current) { setUnsupported(true); setRuntime(null); setError("") }
        return null
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      if (data.runtime?.bridge) {
        const extensions = typeof window === "undefined" ? undefined : window.dshDesktop?.mainExtensions
        if (typeof extensions?.status === "function") {
          const merge = status => ({ ...data.runtime.bridge, mainExtension: status, code: status.code, command: undefined,
            state: status.state === "loaded" ? "installed" : status.state === "not-installed" ? "missing" : "stale" })
          // The shell's status call probes the live extension carrier, which can take tens of
          // seconds on a wedged relay — far longer than the route's cached report. Give it a
          // short deadline: on time it merges into this paint, otherwise the report renders
          // without it and the late answer refines the panel in the background.
          const pending = extensions.status("dsh-builtin-browser")
          const status = await Promise.race([
            pending,
            new Promise(resolve => setTimeout(() => resolve(undefined), 1500)),
          ])
          if (status !== undefined) data.runtime.bridge = merge(status)
          else void pending.then(late => {
            if (!alive.current) return
            setRuntime(current => current === null ? current : { ...current, bridge: merge(late) })
          }).catch(() => { })
        } else if (!data.runtime.bridge.mainExtension) {
          data.runtime.bridge = { ...data.runtime.bridge, code: "DESKTOP_MAIN_EXTENSION_UNSUPPORTED" }
        }
      }
      if (!alive.current) return null
      setUnsupported(false)
      setRuntime(data && data.runtime ? data.runtime : null)
      setError("")
      return data && data.runtime ? data.runtime : null
    } catch (failure) {
      if (!alive.current) return null
      setError(String(failure && failure.message ? failure.message : failure))
      return null
    }
  }, [])

  const bridgeActivePhases = ["armed", "closing", "installing", "restarting", "verifying"]
  const bridgeActive = bridgeJob !== null && bridgeRetryable !== true && bridgeActivePhases.includes(bridgeJob.phase)
  const readBridgeJob = useCallback(async () => {
    try {
      const response = await fetch(AUTOMATIC_MAINTENANCE_ROUTE, { headers: { accept: "application/json" } })
      if (!response.ok) return
      const data = await response.json()
      if (!alive.current || bridgeSubmitting.current || data.ok !== true || data.protocol !== 1 || !data.job || typeof data.job.id !== "string") return
      if (bridgePending.current && bridgeJobId.current !== null && bridgeJobId.current !== data.job.id) return
      bridgeJobId.current = data.job.id
      // A retryable job is dead, whatever its saved phase says: it must not keep the button
      // disabled or the panel reporting progress for a worker that no longer exists.
      bridgePending.current = data.retryable !== true && ["armed", "closing", "installing", "restarting", "verifying"].includes(data.job.phase)
      setBridgeJob(data.job)
      setBridgeRetryable(data.retryable === true)
      if (data.job.phase === "completed") void read()
    } catch { /* The desktop is briefly offline while maintenance restarts it. Keep its job. */ }
    finally { if (alive.current) setBridgePollVersion(version => version + 1) }
  }, [read])

  useEffect(() => {
    alive.current = true
    void read()
    void readBridgeJob()
    return () => { alive.current = false }
  }, [read, readBridgeJob, channel])

  useEffect(() => {
    // An active job polls fast, a retryable one slowly: a cancelled job shown here can be
    // retried from another surface, and without a poll its "maintenance cancelled" line would
    // stay after the retry completed.
    if (!bridgeActive && bridgeRetryable !== true) return undefined
    const timer = setTimeout(() => { void readBridgeJob() }, bridgeActive ? 1000 : 5000)
    return () => clearTimeout(timer)
  }, [bridgeActive, bridgeRetryable, bridgeJob, bridgePollVersion, readBridgeJob])

  // Poll only while a download is running or a kicked-off carrier refresh is still in flight:
  // those are the states that change on their own, and a poll in any other state would be a
  // background request per panel per two seconds forever.
  const preparing = runtime !== null && runtime.electron.state === "preparing"
  const carrierRefreshPending = runtime?.carrierRefreshPending === true
  useEffect(() => {
    if (!preparing && !carrierRefreshPending) return undefined
    const timer = setTimeout(() => { void read() }, 2000)
    return () => clearTimeout(timer)
  }, [preparing, carrierRefreshPending, runtime, read])

  const prepare = async () => {
    setBusy(true)
    setError("")
    try {
      const response = await fetch(RUNTIME_PROVISION_ROUTE, {
        method: "POST",
        headers: { accept: "application/json" },
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`)
      if (alive.current && data && data.runtime) setRuntime(data.runtime)
    } catch (failure) {
      if (alive.current) setError(String(failure && failure.message ? failure.message : failure))
    } finally {
      if (alive.current) setBusy(false)
      void read()
    }
  }

  const bridgeAction = async (requested = "reinstall") => {
    const action = requested
    if (bridgePending.current || busy || bridgeActive) return
    const desktopMenu = () => typeof document.querySelector === "function"
      ? document.querySelector("[data-windows-menu]")?.shadowRoot?.querySelector("button") : null
    const runningTauri = runtime?.shell?.kind === "tauri" && runtime.shell.running === true
    // Windows hosts draw their own menu; macOS uses the native menu bar, so the host preload is the proof.
    const inDesktop = runningTauri || typeof desktopMenu()?.click === "function" || (globalThis.dshDesktop !== null && typeof globalThis.dshDesktop === "object")
    if (!inDesktop) {
      setBridgeError({ key: "readiness.bridge.localOnly" })
      return
    }
    bridgePending.current = true
    bridgeSubmitting.current = true
    setBridgeBusy(action)
    setBridgeJob(null)
    setBridgeError(null)
    let accepted = false
    try {
      const response = await fetch(AUTOMATIC_MAINTENANCE_ROUTE, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ action, locale: getCurrentLocale().toLowerCase().startsWith("zh") ? "zh" : "en" }),
      })
      const data = await response.json().catch(() => ({}))
      if (response.status === 404) {
        if (alive.current) setBridgeError({ key: "readiness.bridge.unsupported" })
        return
      }
      if (!response.ok || data.ok !== true) throw new Error(data.error || data.output || `HTTP ${response.status}`)
      if (data.protocol !== 1 || data.accepted !== true || typeof data.job?.id !== "string" || data.job.phase !== "armed" || data.job.action !== action) throw new Error("invalid bridge maintenance acknowledgement")
      accepted = true
      bridgeJobId.current = data.job.id
      if (alive.current) setBridgeJob(data.job)
      if (data.quit === "self") return
      const menu = desktopMenu()
      if (typeof menu?.click !== "function") throw new Error(t("readiness.bridge.localOnly"))
      // The armed worker selects Exit in this official native menu. This opens that menu only
      // after the new maintenance endpoint has acknowledged the handoff.
      menu.click()
    } catch (failure) {
      if (alive.current) setBridgeError({ key: "readiness.bridge.actionFailed", detail: String(failure && failure.message ? failure.message : failure) })
    } finally {
      bridgeSubmitting.current = false
      if (!accepted) bridgePending.current = false
      if (alive.current) setBridgeBusy(null)
    }
  }

  if (unsupported) return null
  if (runtime === null) {
    return h("div", { style: styles.wrap }, [
      h("p", { key: "l", style: styles.lead }, error === "" ? t("readiness.loading") : `${t("readiness.failed")} ${error}`),
    ])
  }

  // Usable is one colour. CDP readiness, a detected browser that has not been launched yet, and the
  // Web sidebar all mean "this works"; amber stays for genuinely unusable states.
  // `isDesktop`/`carrierIsSidebar` are declared below; inline those two facts here. Usable is one
  // colour: CDP readiness, a detected-but-not-yet-launched browser, and the Web sidebar all mean
  // "this works"; amber stays for genuinely unusable states.
  const desktopNow = typeof globalThis.dshDesktop === "object" && globalThis.dshDesktop !== null
  const sidebarNow = runtime.resolvedCarrier === "sidebar" || runtime.carrier === "sidebar" || runtime.carrier === "bundled"
  const usable = runtime.readiness === "ready" || (!desktopNow && sidebarNow)
    // A detected browser is usable: the plugin launches it over CDP on the first command, so
    // "found but not connected yet" is not a warning — that was the amber badge the user kept seeing.
    || runtime.systemBrowser?.present === true
  const tone = usable ? styles.badgeOk
    : runtime.readiness === "blocked" ? styles.badgeWarn : styles.badgeUnknown
  const row = (key, label, value) => [
    h("span", { key: `${key}-k`, style: styles.kvKey }, label),
    h("span", { key: `${key}-v`, style: styles.kvVal }, value),
  ]
  // "Installed" and "running" are different facts, and the gap between them is the most common
  // broken state there is (the desktop app is simply closed). The row says which one it means —
  // and when the host does not report the running half at all, it says the plain truth rather
  // than inferring "not running" from an absent field.
  const bridgeLabel = runtime.bridge.state !== "installed"
    ? t(`readiness.bridge.${runtime.bridge.state}`)
    : runtime.bridge.running === true
      ? t("readiness.bridge.installedRunning")
      : runtime.bridge.running === false
        ? t("readiness.bridge.installedNotRunning")
        : t("readiness.bridge.installed")
  const resolvedCarrier = runtime.resolvedCarrier ?? (runtime.carrier === "auto"
    ? runtime.bridge.state === "installed" && runtime.bridge.running === true ? "sidebar"
      : runtime.systemBrowser?.present === true ? "system" : "bundled"
    : runtime.carrier)
  const systemName = ({ chrome: "Chrome", edge: "Edge", brave: "Brave" })[runtime.systemBrowser?.kind ?? runtime.channel] ?? t("readiness.system")
  const systemLabel = runtime.systemBrowser?.checked === true
    ? t(runtime.systemBrowser.present ? "readiness.status.systemReady" : "readiness.status.systemMissing").replace("{browser}", systemName)
    : t("readiness.status.checkPending")
  // A third-party desktop shell is never patched (issue #62): no bridge controls, and the system
  // browser is recommended first because it works from this page right now.
  // Which rows and diagnostics belong to the selected carrier: bridge/patch are sidebar-only,
  // native-host registration is the Installed Chrome/Edge path only. Showing every carrier's
  // errors at once is what made all three modes look identically broken.
  // `bundled` is the legacy name of the sidebar carrier, so it counts as sidebar here too.
  const carrierIsSidebar = resolvedCarrier === "sidebar" || runtime.carrier === "sidebar" || runtime.carrier === "bundled"
  const selectedSystemBrowser = runtime.channel === "edge" ? "edge" : runtime.channel === "chrome" ? "chrome" : undefined
  const thirdPartyShell = runtime.shell?.kind === "third-party-shell"
  const shellBrowserName = runtime.shell?.recommendedCarrier === "edge" ? "Edge" : "Chrome"
  const extensionDisconnected = runtime.extension?.state === 'not-connected' || runtime.extension?.state === 'extension-missing'
  // Desktop presence is the only honest signal for the bridge / host-patch / extension rows: a
  // Desktop install on disk is not proof that THIS page is the Desktop shell, and the Web surface
  // has none of those three things. Defined before `stateLabel`, which must not report a bridge
  // state on the Web surface.
  const runningTauri = runtime.shell?.kind === "tauri" && runtime.shell.running === true
  const isDesktop = runningTauri || typeof globalThis.dshDesktop === "object" && globalThis.dshDesktop !== null
  const isSystemCarrier = runtime.channel === 'chrome' || runtime.channel === 'edge'
  const showExtensionSetup = experimental && isDesktop && isSystemCarrier && systemProfile === 'user'
  // A healthy bridge makes an older terminal failure stale: the record on disk is only replaced
  // when the next maintenance starts, so it must not keep colouring the panel red (issue #142).
  const bridgeHealthy = runtime.bridge.state === "installed" && runtime.bridge.running === true
  // The patch row is about the sidebar carrier only, and only while this Desktop build cannot
  // provide native views by itself: a host that already exposes them needs nothing from us, so
  // the row is absent instead of offering a no-op install.
  const channelIsSidebar = runtime.channel === 'sidebar' || runtime.channel === 'bundled'
  const nativeViewsPresent = typeof globalThis.dshDesktop?.browser?.nativeViews === 'object'
  const stateLabel = resolvedCarrier === "extension" ? extensionDisconnected ? t('extension.notConnected') : runtime.extension?.detail ?? t("readiness.state.blocked")
    : resolvedCarrier === "system" || resolvedCarrier === "cdp" ? systemLabel
    : resolvedCarrier === "sidebar"
      ? !isDesktop ? t("readiness.status.webSidebar")
      : thirdPartyShell ? t("readiness.status.thirdPartyShell")
      : runtime.shell?.kind === "tauri" ? t(runtime.shell.hostPatch?.status === "applied" ? "readiness.status.tauriReady" : "readiness.status.tauriPatchMissing")
      : t(runtime.bridge.state === "installed"
        ? runtime.bridge.running === true ? "readiness.status.bridgeReady"
          : runtime.bridge.running === false ? "readiness.status.bridgeStopped" : "readiness.status.bridgeInstalled"
        : runtime.bridge.state === "stale" ? "readiness.status.bridgeStale"
          : runtime.bridge.state === "missing" ? "readiness.status.bridgeMissing" : "readiness.status.desktopMissing")
      : t(runtime.electron.state === "present" || runtime.electron.state === "ready" ? "readiness.status.bundledReady"
        : runtime.electron.state === "preparing" ? "readiness.status.bundledPreparing"
          : runtime.electron.state === "failed" ? "readiness.status.bundledFailed" : "readiness.status.bundledMissing")
  const controlsBusy = busy || bridgeBusy !== null || bridgeActive
  // (Desktop detection moved above `stateLabel`: the Web surface must not report bridge states.)
  const extensionAction = async () => {
    setBusy(true)
    try {
      const result = await requestExtensionSetup()
      setExtensionMessage(t(result.connected ? 'extension.connected' : result.store ? 'extension.storeHint' : 'extension.loadHint'))
    } catch (failure) { setExtensionMessage(String(failure.message ?? failure)) }
    finally { setBusy(false); void read() }
  }
  const extensionButton = h("button", { key: "install-extension", type: "button", style: styles.button, disabled: controlsBusy, onClick: extensionAction }, t('extension.button'))
  // `unsupported-layout`: the desktop is recognized, but this build has no host-patch spec for its
  // main entry. Offering the install would only produce a failure, so the panel explains the state
  // and points at the web sidebar instead (issue #112).
  const canManageBridge = isDesktop && runtime.shell?.patchable !== false
    && (runningTauri || runtime.bridge.present === true && runtime.bridge.state !== "absent" && runtime.bridge.state !== "unsupported-layout")
  const unsupportedLayout = runtime.bridge.state === "unsupported-layout"
  const extensionUnsupported = runtime.bridge.code === "DESKTOP_MAIN_EXTENSION_UNSUPPORTED"
  const bridgeButtonBusy = bridgeBusy !== null || bridgeActive
  const bridgeButtonStyle = controlsBusy || preparing ? { ...styles.button, cursor: "default", opacity: .6 } : styles.button
  const bridgeJobError = typeof bridgeJob?.error === "string" ? bridgeJob.error : ""
  const bridgeJobOutput = typeof bridgeJob?.output === "string" ? bridgeJob.output : ""
  const bridgeJobDiagnostic = bridgeJobOutput !== "" && bridgeJobError.includes(bridgeJobOutput)
    ? bridgeJobError : [bridgeJobError, bridgeJobOutput].filter(Boolean).join("\n")

  return h("div", { style: styles.group }, [
    h("div", { key: "head", className: "dsh-bb-row", style: styles.row }, [
      h("span", { key: "title" }, t("readiness.title")),
      h("span", { key: "state", role: "status", style: { ...styles.badge, ...tone } }, stateLabel),
    ]),
    showExtensionSetup && runtime.extension ? h("div", { key: "extension" }, [
      resolvedCarrier !== 'extension' && extensionDisconnected ? h('p', { key: 'fallback-hint', role: 'status', style: styles.hint }, t('extension.notConnected')) : null,
      h("p", { key: "profile", role: "status", style: styles.hint }, [runtime.extension.browser, runtime.extension.profile, runtime.extension.connectionId, runtime.extension.state].filter(Boolean).join(" · ")),
      h("p", { key: "quiet", style: styles.hint }, t("extension.quiet")),
      h('p', { key: 'hint', style: styles.hint }, t('extension.loadHint')),
    ]) : null,
    canManageBridge ? h("div", { key: "bridge-controls" }, [
      extensionUnsupported ? h("p", { key: "extension-unsupported", role: "status", style: styles.hint }, t("readiness.bridge.extensionUnsupported"))
        : runtime.bridge.mainExtension ? h("p", { key: "extension-status", role: "status", style: styles.hint },
          `${t("readiness.bridge.extension." + runtime.bridge.mainExtension.state)}${runtime.bridge.mainExtension.version ? " · " + runtime.bridge.mainExtension.version : ""}${runtime.bridge.mainExtension.code ? " · " + runtime.bridge.mainExtension.code : ""}`) : null,
      h("div", { key: "row", className: "dsh-bb-row", style: styles.row }, [
        h("span", { key: "title" }, t("readiness.bridge")),
        h("button", { key: "reinstall", type: "button", style: bridgeButtonStyle, disabled: controlsBusy || preparing, "aria-busy": bridgeButtonBusy ? "true" : undefined, onClick: () => bridgeAction("reinstall") }, t(bridgeRetryable ? "readiness.bridge.retry" : "readiness.bridge.reinstall")),
        // The only way out when the desktop integration itself is the problem: revert and stop,
        // instead of reinstall-and-repatch (#126). Kept next to reinstall so the row stays honest.
        runningTauri ? null : h("button", { key: "uninstall", type: "button", style: bridgeButtonStyle, disabled: controlsBusy || preparing, onClick: () => bridgeAction("uninstall") }, t("readiness.bridge.uninstall")),
        showExtensionSetup ? extensionButton : null,
      ]),
      h("p", { key: "hint", role: bridgeBusy !== null || bridgeActive ? "status" : undefined, style: styles.hint }, t(bridgeBusy !== null ? "readiness.bridge.working" : bridgeActive ? "readiness.bridge.progressHint" : "readiness.bridge.maintenanceHint")),
    ]) : null,
    thirdPartyShell ? h("div", { key: "third-party-shell", role: "status" }, [
      h("p", { key: "use-browser", style: styles.hint }, t("readiness.shell.thirdParty.useBrowser").replaceAll("{browser}", shellBrowserName)),
      h("p", { key: "official", style: styles.hint }, t("readiness.shell.thirdParty.official")),
    ]) : null,
    showExtensionSetup && !canManageBridge ? extensionButton : null,
    // Host patch gets its own row, and only when a patch spec matches this Desktop build. A
    // third-party shell or an unsupported version has no patchable target, so the row is absent
    // rather than a dead "unsupported" line.
    isDesktop && channelIsSidebar && !nativeViewsPresent && runtime.shell?.patchable === true ? h("div", { key: "host-patch-row", className: "dsh-bb-row", style: styles.row }, [
      h("span", { key: "title" }, t("readiness.hostPatch")),
      h("span", { key: "state", role: "status", style: styles.hint }, t(runtime.shell?.hostPatch?.status === "applied" ? "readiness.hostPatch.applied" : "readiness.hostPatch.absent")),
    ]) : null,
    showExtensionSetup && extensionMessage ? h('p', { key: 'extension-message', role: 'status', style: styles.hint }, extensionMessage) : null,
    h('p', { key: 'active-carrier', role: 'status', style: styles.hint }, [runtime.resolvedCarrier, runtime.controlledProfile, runtime.fallbackReason, runtime.extension?.registration?.detail].filter(Boolean).join(' · ')),
    // A failed native-host registration is not the user's fault and not a raw command dump: on
    // Windows it is usually EPERM (the registry write needs elevation). Say what it means and
    // keep the exact command in the diagnostics block below.
    ...(selectedSystemBrowser === undefined ? [] : Object.entries(runtime.nativeHostRegistration ?? {})
      .filter(([browser, status]) => experimental && isDesktop && !status.registered && browser === selectedSystemBrowser)
      .map(([browser, status]) => {
        const detail = String(status.detail ?? "")
        const needsAdmin = /EPERM|EACCES|Access is denied/iu.test(detail)
        return h("p", { key: "registration-" + browser, role: "status", style: needsAdmin ? styles.hint : styles.error },
          needsAdmin ? t("readiness.registration.needsAdmin").replaceAll("{browser}", browser) : browser + ': ' + detail)
      })),
    bridgeActive ? h("p", { key: "bridge-progress", role: "status", style: styles.hint }, t(`readiness.bridge.phase.${bridgeJob.phase}`)) : null,
    bridgeJob?.phase === "completed" ? h("p", { key: "bridge-result", role: "status", style: styles.hint }, t("readiness.bridge.installedDone")) : null,
    bridgeJob?.hostPatch ? h("p", { key: "host-patch", role: "status", style: styles.hint },
      `${t("readiness.hostPatch")}: ${t("readiness.hostPatch." + bridgeJob.hostPatch.status.replaceAll(" ", "-"))}`) : null,
    isDesktop && carrierIsSidebar && !bridgeHealthy && (bridgeJob?.phase === "failed" || bridgeJob?.phase === "cancelled") ? h("p", { key: "bridge-job-error", role: "alert", style: styles.error }, t(`readiness.bridge.${bridgeJob.phase}`)) : null,
    isDesktop && carrierIsSidebar && bridgeError !== null ? h("p", { key: "bridge-error", role: "alert", style: styles.error }, t(bridgeError.key)) : null,
    isDesktop && carrierIsSidebar && runtime.bridge.state === "stale" ? h("p", { key: "bridge-compatibility-error", role: "alert", style: styles.error }, runtime.bridge.detail) : null,
    h("details", { key: "diagnostics", className: "dsh-bb-diagnostics" }, [
      h("summary", { key: "title", style: styles.hint }, t("readiness.details")),
      h("div", { key: "kv", style: styles.kv }, [
        ...row("carrier", t("readiness.channel"), t(`readiness.carrier.${runtime.carrier}`)),
        runtime.resolvedCarrier ? row("resolved-carrier", t("readiness.resolvedCarrier"), t(`readiness.carrier.${runtime.resolvedCarrier}`)) : null,
        runtime.systemBrowser?.checked === true ? row("system", t("readiness.system"), systemLabel) : null,
        ...row("electron", t("readiness.electron"), t(`readiness.electron.${runtime.electron.state}`)),
        ...(carrierIsSidebar ? row("bridge", t("readiness.bridge"), bridgeLabel) : []),
      ]),
      runtime.systemBrowser?.path ? h("code", { key: "system-path", style: styles.mono }, runtime.systemBrowser.path) : null,
      bridgeError?.detail ? h("code", { key: "bridge-error-detail", style: styles.mono }, bridgeError.detail) : null,
      carrierIsSidebar && bridgeJobDiagnostic !== "" ? h("code", { key: "bridge-job-detail", style: styles.mono }, bridgeJobDiagnostic) : null,
      // A host peer that does not resolve is what makes four entries stay inactive on a Desktop
      // install that shipped the plugin without its peers (issue #59): name it here so a reporter
      // can paste one line instead of describing the symptom.
      ...(runtime.peers ?? []).filter(peer => !peer.resolved).map(peer =>
        h("code", { key: "peer-" + peer.name, style: styles.mono }, `${peer.name}: ${peer.error ?? "unresolved"}`)),
        // The carrier decision trail (issue #106): which browser was adopted last, and why.
        ...(runtime.carrierHistory ?? []).map((reason, index) => h("code", { key: "carrier-" + index, style: styles.mono }, reason)),
      // The exact command a human needs when a registration failed (elevation, wrong browser).
      ...Object.entries(runtime.nativeHostRegistration ?? {}).filter(([, status]) => !status.registered)
        .map(([browser, status]) => h("code", { key: "registration-detail-" + browser, style: styles.mono }, String(status.detail ?? ""))),
      runtime.electron.state === "failed" || runtime.electron.state === "skipped"
        ? h("p", { key: "edetail", style: styles.hint }, runtime.electron.detail) : null,
      runtime.bridge.state === "installed" && runtime.bridge.running === false
        ? h("p", { key: "bdetail", style: styles.hint }, runtime.bridge.runningDetail ?? runtime.bridge.detail) : null,
      runtime.bridge.command
        ? h("p", { key: "command", style: styles.hint }, [
          h("span", { key: "label" }, t("readiness.fix")),
          h("code", { key: "value", style: styles.mono }, runtime.bridge.command),
        ]) : null,
      h("button", {
        key: "recheck",
        type: "button",
        style: styles.button,
        disabled: controlsBusy || preparing,
        onClick: () => { void read(true) },
      }, t("readiness.recheck")),
    ]),
    runtime.canProvision || preparing
      ? h("div", { key: "buttons", style: styles.buttons }, [
        preparing ? h("span", { key: "progress", role: "status", style: styles.hint }, t("readiness.preparing")) : null,
        runtime.canProvision ? h("button", { key: "prepare", type: "button", style: styles.button, disabled: controlsBusy, onClick: () => { void prepare() } }, t("readiness.prepare")) : null,
      ]) : null,
    error !== "" ? h("p", { key: "error", role: "alert", style: styles.error }, t("readiness.failed") + " " + error) : null,
  ])
}

/** Save the delivery fields together so moving focus never writes a partial template. */

  return { Dropdown, Toggle, HostPatchControls, Readiness }
}
