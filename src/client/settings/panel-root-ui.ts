import { compatUserAction } from '../../compat/user-actions.ts'
import {
  AUTOMATIC_MAINTENANCE_ROUTE,
  COMPAT_REPORT_ROUTE,
  PROFILE_STORAGE_ROUTE,
  TELEMETRY_PREVIEW_ROUTE,
  TELEMETRY_UPLOAD_ROUTE,
} from '../../../assets/browser-policy.mjs'

const ICON_PATHS = {
  refresh: [
    { tag: "path", d: "M21 11a9 9 0 1 0-2.64 7.36M21 4v7h-7" },
  ],
  gear: [
    { tag: "circle", cx: 12, cy: 12, r: 3 },
    { tag: "path", d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" },
  ],
  shield: [
    { tag: "path", d: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" },
  ],
  key: [
    { tag: "circle", cx: 7.5, cy: 15.5, r: 4.5 },
    { tag: "path", d: "m21 2-9.6 9.6" },
    { tag: "path", d: "m15.5 7.5 3 3L22 7l-3-3" },
  ],
  sliders: [
    { tag: "line", x1: 4, y1: 21, x2: 4, y2: 14 },
    { tag: "line", x1: 4, y1: 10, x2: 4, y2: 3 },
    { tag: "line", x1: 12, y1: 21, x2: 12, y2: 12 },
    { tag: "line", x1: 12, y1: 8, x2: 12, y2: 3 },
    { tag: "line", x1: 20, y1: 21, x2: 20, y2: 16 },
    { tag: "line", x1: 20, y1: 12, x2: 20, y2: 3 },
    { tag: "line", x1: 1, y1: 14, x2: 7, y2: 14 },
    { tag: "line", x1: 9, y1: 8, x2: 15, y2: 8 },
    { tag: "line", x1: 17, y1: 16, x2: 23, y2: 16 },
  ],
  globe: [
    { tag: "circle", cx: 12, cy: 12, r: 9 },
    { tag: "path", d: "M3 12h18" },
    { tag: "path", d: "M12 3a14.5 14.5 0 0 0 0 18 14.5 14.5 0 0 0 0-18Z" },
  ],
  layout: [
    { tag: "rect", x: 3, y: 3, width: 18, height: 18, rx: 2 },
    { tag: "line", x1: 3, y1: 9, x2: 21, y2: 9 },
    { tag: "line", x1: 9, y1: 21, x2: 9, y2: 9 },
  ],
  database: [
    { tag: "ellipse", cx: 12, cy: 5, rx: 9, ry: 3 },
    { tag: "path", d: "M3 5v14a9 3 0 0 0 18 0V5" },
    { tag: "path", d: "M3 12a9 3 0 0 0 18 0" },
  ],
  download: [
    { tag: "path", d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" },
    { tag: "polyline", points: "7 10 12 15 17 10" },
    { tag: "line", x1: 12, y1: 15, x2: 12, y2: 3 },
  ],
  activity: [
    { tag: "polyline", points: "22 12 18 12 15 21 9 3 6 12 2 12" },
  ],
  file: [
    { tag: "path", d: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" },
    { tag: "polyline", points: "14 2 14 8 20 8" },
  ],
  check: [
    { tag: "circle", cx: 12, cy: 12, r: 9 },
    { tag: "polyline", points: "9 12 11 14 15 10" },
  ],
  alert: [
    { tag: "path", d: "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" },
    { tag: "line", x1: 12, y1: 9, x2: 12, y2: 13 },
    { tag: "line", x1: 12, y1: 17, x2: 12.01, y2: 17 },
  ],
  copy: [
    { tag: "rect", x: 9, y: 9, width: 13, height: 13, rx: 2 },
    { tag: "path", d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" },
  ],
}

export function createPanelRoot({
  h,
  useCallback,
  useEffect,
  useRef,
  useState,
  useLocaleVersion,
  getTranslate,
  callSettings,
  controls,
  sections,
  styles,
}) {
  const { Dropdown, Toggle, HostPatchControls, Readiness } = controls
  const { DeliverySettings, CookieDiagnostics, CredentialsSettings } = sections
  const translateNow = key => getTranslate()(key)
  const tt = (key, fallback) => {
    const value = translateNow(key)
    return value === key ? fallback : value
  }

  const icon = (name, size = 14) => h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.75,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": true,
      style: { flexShrink: 0 },
    },
    (ICON_PATHS[name] ?? []).map((shape, index) => {
      const { tag, ...attrs } = shape
      return h(tag, { key: index, ...attrs })
    }),
  )

  function CompatibilityReport({ onChooseCarrier, onPatch, onSummary } = {}) {
    useLocaleVersion()
    const t = translateNow
    const [report, setReport] = useState(null)
    const [error, setError] = useState("")
    const [unsupported, setUnsupported] = useState(false)
    const alive = useRef(true)

    const read = useCallback(async () => {
      try {
        const response = await fetch(COMPAT_REPORT_ROUTE, { headers: { accept: "application/json" } })
        if (response.status === 404) {
          if (alive.current) {
            setUnsupported(true)
            setReport(null)
            setError("")
            onSummary?.({ unsupported: true, issues: 0, error: "" })
          }
          return
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.json()
        if (!alive.current) return
        const nextReport = data && data.report ? data.report : null
        setUnsupported(false)
        setReport(nextReport)
        setError("")
        // Deliberate policy gates (reasonCode `<gate>-gate-off`) are user intent from the
        // Permissions settings, an unknown capability means the host has not proven support
        // either way, and native-sidebar rows on a web/no-sidebar host are structurally
        // inapplicable; none is a host health problem. They stay visible in the detailed report
        // below but never count as health issues that auto-expand the banner.
        const hostKind = nextReport?.host?.kind
        const inapplicableNativeSidebar = decision => decision.reasonCode === "native-sidebar-host-not-applicable"
          || ((hostKind === "web" || hostKind === "none") && decision.feature.startsWith("sidebar."))
        // Host-level maintenance limitations (host-absent, host-third-party-readonly, ...)
        // describe a host the plugin refuses to patch, not a browser problem the operator
        // can resolve by changing carrier or permissions. Keep them in the detailed report
        // but out of the health-issue count.
        const hostOwnedMaintenanceLimitation = decision => decision.feature === "maintenance.patch"
          && /^host-/.test(decision.reasonCode ?? "")
        const issues = (nextReport?.decisions ?? []).filter(decision => decision.status !== "available"
          && decision.status !== "unknown"
          && decision.reasonCode !== "carrier-capability-unknown"
          && !inapplicableNativeSidebar(decision)
          && !hostOwnedMaintenanceLimitation(decision)
          && !/-gate-off$/.test(decision.reasonCode ?? "")).length
        onSummary?.({ unsupported: false, issues, error: "" })
      } catch (failure) {
        if (!alive.current) return
        const message = String(failure && failure.message ? failure.message : failure)
        setError(message)
        onSummary?.({ unsupported: false, issues: 0, error: message })
      }
    }, [onSummary])

    useEffect(() => {
      alive.current = true
      void read()
      return () => { alive.current = false }
    }, [read])

    if (unsupported) return null
    if (report === null) {
      return h("section", { style: styles.group }, [
        h("h3", { key: "title", style: styles.groupTitle }, tt("compat.title", "Compatibility")),
        error === ""
          ? h("p", { key: "loading", role: "status", style: styles.hint }, tt("compat.loading", "Checking compatibility…"))
          : h("p", { key: "error", role: "alert", style: styles.error }, `${tt("compat.failed", "Could not read the compatibility report:")} ${error}`),
        error !== "" ? h("button", { key: "retry", type: "button", style: styles.button, onClick: () => void read() }, t("retry")) : null,
      ])
    }

    const counts = { available: 0, degraded: 0, unknown: 0, unavailable: 0 }
    for (const decision of report.decisions ?? []) counts[decision.status] = (counts[decision.status] ?? 0) + 1
    const rows = (report.decisions ?? []).filter(decision => decision.status !== "available")
    const actions = []
    const seenActions = new Set()
    for (const decision of rows) {
      const action = compatUserAction(decision.userAction)
      if (action !== undefined && !seenActions.has(action.id)) {
        seenActions.add(action.id)
        actions.push(action)
      }
    }
    const runAction = action => {
      if (action.id === "retry") { void read(); return }
      if (action.id === "choose-chrome" || action.id === "choose-edge") {
        onChooseCarrier?.(action.target)
        return
      }
      if (action.id === "enable-execute") onPatch?.({ actions: { allowExecute: true } })
      if (action.id === "enable-download") onPatch?.({ actions: { allowDownload: true } })
      if (action.id === "report-compatibility") window.open?.(COMPAT_REPORT_ROUTE, "_blank", "noopener")
      if (action.id === "open-settings") document.querySelector?.(".dsh-bb-settings")?.scrollIntoView?.({ behavior: "smooth", block: "start" })
      if (action.id === "install-bridge" && window.confirm?.(tt("compat.action.installBridge.confirm", "Installing or repairing the sidebar bridge may restart the host. Continue?"))) {
        void fetch(AUTOMATIC_MAINTENANCE_ROUTE, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ action: "reinstall" }),
        }).then(async response => {
          const result = await response.json().catch(() => undefined)
          if (!response.ok || result?.ok === false) throw new Error(result?.error ?? result?.detail ?? `HTTP ${response.status}`)
          if (result?.quit === "menu") {
            const menu = typeof document.querySelector === "function"
              ? document.querySelector("[data-windows-menu]")?.shadowRoot?.querySelector("button") : null
            if (typeof menu?.click !== "function") throw new Error(tt("readiness.bridge.localOnly", "This action is only available in DSH Desktop."))
            menu.click()
          }
          return read()
        }).catch(error => window.alert?.(tt("compat.action.installBridge.failed", "Could not install or repair the sidebar bridge: {error}").replace("{error}", error instanceof Error ? error.message : String(error))))
      }
    }

    return h("section", { style: styles.group }, [
      h("h3", { key: "title", style: styles.groupTitle }, tt("compat.title", "Compatibility")),
      h("p", { key: "summary", style: styles.hint }, tt("compat.summary", "{available} available · {degraded} degraded · {unknown} unknown · {unavailable} unavailable")
        .replace("{available}", counts.available).replace("{degraded}", counts.degraded).replace("{unknown}", counts.unknown).replace("{unavailable}", counts.unavailable)),
      rows.length === 0 ? h("p", { key: "ok", style: styles.hint }, tt("compat.allAvailable", "Every feature is available on this host.")) : null,
      ...rows.slice(0, 8).map(decision => h("div", { key: decision.feature, className: "dsh-bb-row", style: styles.row }, [
        h("span", { key: "text", style: styles.label }, [
          h("span", { key: "feature" }, decision.feature),
          h("span", { key: "reason", style: styles.hint }, `${tt("compat.status." + decision.status, decision.status)} · ${decision.reasonCode}${decision.limitations?.length ? " · " + decision.limitations.join(", ") : ""}`),
        ]),
      ])),
      rows.length > 8 ? h("p", { key: "more", style: styles.hint }, tt("compat.more", "{count} more; the compatibility report route has the complete machine-readable report.").replace("{count}", rows.length - 8)) : null,
      (() => {
        const recheckLabel = tt("compat.recheck", "Recheck"); const extraActions = actions.filter(action => action.id !== "recheck" && action.kind !== "recheck" && tt(action.labelKey, action.id) !== recheckLabel)
        return extraActions.length > 0 ? h("div", { key: "actions", style: { display: "flex", gap: "8px", flexWrap: "wrap", padding: "8px 0" } }, extraActions.map(action => h("button", {
          key: action.id,
          type: "button",
          style: styles.button,
          title: tt(action.detailKey, action.detailKey),
          onClick: () => runAction(action),
        }, tt(action.labelKey, action.id)))) : null
      })(),
      h("p", { key: "registration", style: styles.hint }, tt("compat.registrationNotice", "Tool registration updates automatically after Agent permission or browser carrier settings change. Rechecking still refreshes host/carrier facts that settings do not control.")),
      h("button", { key: "refresh", type: "button", style: styles.button, onClick: () => void read() }, tt("compat.recheck", "Recheck")),
    ])
  }

  function ProfileStorage({ channel }) {
    useLocaleVersion()
    const [usage, setUsage] = useState(null)
    const [state, setState] = useState("loading")
    const [confirm, setConfirm] = useState(false)
    const load = useCallback(async (clear = false) => {
      setConfirm(false)
      setState("loading")
      try {
        const response = await fetch(PROFILE_STORAGE_ROUTE, {
          method: clear ? "POST" : "GET", headers: { "x-dsh-profile": channel, accept: "application/json" },
        })
        const result = await response.json()
        if (!response.ok || !result.ok) throw new Error()
        setUsage(result)
        setState(clear ? "done" : "ready")
      } catch { setState(clear ? "blocked" : "failed") }
    }, [channel])
    useEffect(() => { void load() }, [load])
    const size = bytes => bytes < 1024 ? bytes + " B" : bytes < 1048576 ? Math.ceil(bytes / 1024) + " KB" : (bytes / 1048576).toFixed(1) + " MB"
    const button = (key, fallback, action, disabled = false) => {
      const label = tt("storage." + key, fallback)
      const inactive = disabled || state === "loading"
      const refresh = key === "refresh"
      return h("button", {
        key, type: "button", title: label, "aria-label": label, disabled: inactive, onClick: action,
        style: { ...styles.button, display: "inline-flex", alignItems: "center", justifyContent: "center",
          ...(refresh ? { border: "none", background: "transparent", padding: 0, width: 32 } : {}),
          ...(inactive ? { opacity: .5, cursor: "default" } : {}) },
      }, refresh ? icon("refresh", 16) : label)
    }
    const notice = confirm
        ? tt("storage.question", "Clear web, code and GPU caches? Cookies, bookmarks and site data will be kept.")
        : state === "loading" ? tt("storage.loading", "Checking…")
        : state === "blocked" ? tt("storage.blocked", "Could not clear safely. Close the DSH browser and retry.")
        : state === "failed" ? tt("storage.failed", "Could not read storage. Refresh to retry.")
        : state === "done" ? tt("storage.done", "Cache cleared.") : ""
    return h("div", { className: "dsh-bb-row dsh-bb-storage", style: { ...styles.row, flexWrap: "wrap", rowGap: 8 } }, [
      h("div", { key: "info", style: { ...styles.label, cursor: "auto", flex: "1 1 245px", overflowWrap: "anywhere" } }, [
        h("span", { key: "title" }, [
          tt("storage.title", "DSH profile storage"),
          usage ? h("span", { key: "total", title: tt("storage.total", "Total"), style: { marginInlineStart: 8, fontVariantNumeric: "tabular-nums" } }, size(usage.total)) : null,
        ]),
        h("span", { key: "detail", role: "status", style: styles.hint }, notice || [
          usage ? tt("storage.cache", "Clearable cache") + " " + size(usage.cache) : "",
        ].filter(Boolean).join(" · ")),
      ]),
      h("div", { key: "actions", style: { display: "flex", gap: 6, flexWrap: "wrap", marginInlineStart: "auto" } }, confirm ? [
        button("cancel", "Cancel", () => setConfirm(false)),
        button("confirm", "Confirm clear", () => void load(true)),
      ] : [
        button("refresh", "Refresh", () => void load()),
        button("clear", "Clear cache", () => setConfirm(true), !usage?.cache || state === "failed"),
      ]),
    ])
  }

  function HealthBanner({ channel, systemProfile, onChooseCarrier, onPatch }) {
    useLocaleVersion()
    const [expanded, setExpanded] = useState(false)
    const [userToggled, setUserToggled] = useState(false)
    const [runtimeTone, setRuntimeTone] = useState("unknown")
    const [compatSummary, setCompatSummary] = useState({ unsupported: false, issues: 0, error: "" })
    const handleCompatSummary = useCallback(summary => {
      setCompatSummary(summary)
    }, [])

    const tone = runtimeTone === "error" || compatSummary.error !== ""
      ? "error"
      : runtimeTone === "warn" || compatSummary.issues > 0
        ? "warn"
        : runtimeTone === "ok"
          ? "ok"
          : "unknown"

    useEffect(() => {
      if (!userToggled && (tone === "warn" || tone === "error")) setExpanded(true)
    }, [tone, userToggled])

    const normalizedChannel = channel === "bundled" || channel === "auto" ? "sidebar" : channel
    const channelLabel = tt(`browser.${normalizedChannel}`, normalizedChannel)
    const headline = tone === "ok"
      ? `${tt("settings.health.ready", "Ready")} · ${channelLabel}`
      : tone === "unknown"
        ? `${tt("compat.loading", "Checking status…")} · ${channelLabel}`
        : `${tt("settings.health.attention", "Attention needed")} · ${channelLabel}${compatSummary.issues > 0 ? ` · ${compatSummary.issues}` : ""}`

    return h("section", { className: "dsh-bb-health", "data-tone": tone }, [
      h("div", { key: "bar", className: "dsh-bb-health-bar" }, [
        h("div", { key: "main", className: "dsh-bb-health-main" }, [
          h("span", { key: "dot", className: "dsh-bb-health-dot", "aria-hidden": true }),
          h("span", { key: "text", className: "dsh-bb-health-text" }, headline),
        ]),
        h("button", {
          key: "toggle",
          type: "button",
          className: "dsh-bb-health-toggle",
          "aria-expanded": expanded,
          onClick: () => { setUserToggled(true); setExpanded(value => !value) },
        }, expanded ? tt("settings.health.hide", "Hide details") : tt("settings.health.details", "Details")),
      ]),
      h("div", { hidden: !expanded, style: expanded ? undefined : { display: "none" }, key: "body", className: "dsh-bb-health-body" }, [
        h(Readiness, {
          key: "readiness-" + channel + "-" + systemProfile,
          onTone: setRuntimeTone,
          channel,
          systemProfile,
          experimental: (channel === "chrome" || channel === "edge") && systemProfile === "user",
        }),
        h(CompatibilityReport, { key: "compatibility", onChooseCarrier, onPatch, onSummary: handleCompatSummary }),
      ]),
    ])
  }

  function TelemetryDiagnostics({ settings, busy, patch }) {
    useLocaleVersion()
    const t = translateNow
    const [previewOpen, setPreviewOpen] = useState(false)
    const [preview, setPreview] = useState(null)
    const [status, setStatus] = useState("")
    const [error, setError] = useState("")
    const [working, setWorking] = useState("")
    const alive = useRef(true)
    const previewRoute = TELEMETRY_PREVIEW_ROUTE
    const uploadRoute = TELEMETRY_UPLOAD_ROUTE

    useEffect(() => {
      alive.current = true
      return () => { alive.current = false }
    }, [])

    const loadPreview = useCallback(async () => {
      setWorking("preview")
      setError("")
      try {
        const response = await fetch(previewRoute, { headers: { accept: "application/json" } })
        const data = await response.json().catch(() => undefined)
        if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? `HTTP ${response.status}`)
        if (!alive.current) return
        setPreview(data.snapshot ?? null)
      } catch (failure) {
        if (alive.current) setError(String(failure && failure.message ? failure.message : failure))
      } finally {
        if (alive.current) setWorking("")
      }
    }, [previewRoute])

    const upload = async () => {
      if (working !== "") return
      setWorking("upload")
      setStatus("")
      setError("")
      try {
        let snapshot = preview
        if (snapshot === null) {
          const previewResponse = await fetch(previewRoute, { headers: { accept: "application/json" } })
          const previewData = await previewResponse.json().catch(() => undefined)
          if (!previewResponse.ok || previewData?.ok !== true) throw new Error(previewData?.error ?? `HTTP ${previewResponse.status}`)
          snapshot = previewData.snapshot ?? null
          if (alive.current) setPreview(snapshot)
        }
        const response = await fetch(uploadRoute, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify(snapshot),
        })
        const data = await response.json().catch(() => undefined)
        if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? `HTTP ${response.status}`)
        if (!alive.current) return
        setStatus(t("telemetry.uploaded").replace("{reportId}", data.reportId ?? "—"))
      } catch (failure) {
        if (alive.current) setError(String(failure && failure.message ? failure.message : failure))
      } finally {
        if (alive.current) setWorking("")
      }
    }

    const clear = async () => {
      if (working !== "") return
      if (typeof window.confirm === "function" && !window.confirm(t("telemetry.clear.confirm"))) return
      setWorking("clear")
      setStatus("")
      setError("")
      try {
        const response = await fetch(previewRoute, { method: "DELETE", headers: { accept: "application/json" } })
        const data = await response.json().catch(() => undefined)
        if (!response.ok || data?.ok !== true) throw new Error(data?.error ?? `HTTP ${response.status}`)
        if (!alive.current) return
        setPreview(null)
        setStatus(t("telemetry.cleared"))
        if (previewOpen) void loadPreview()
      } catch (failure) {
        if (alive.current) setError(String(failure && failure.message ? failure.message : failure))
      } finally {
        if (alive.current) setWorking("")
      }
    }

    const endpointEditor = h("div", { key: "endpoint", className: "dsh-bb-row dsh-bb-row-stack", style: { ...styles.row, flexDirection: "column", alignItems: "stretch", gap: "8px" } }, [
      h("span", { key: "text", style: styles.label }, [
        h("span", { key: "label" }, t("telemetry.uploadEndpoint")),
        h("span", { key: "hint", style: styles.hint }, t("telemetry.uploadEndpoint.hint")),
      ]),
      h("input", {
        key: "input",
        type: "url",
        className: "dsh-bb-input",
        defaultValue: settings.telemetry?.uploadEndpoint ?? "",
        disabled: busy || working !== "",
        placeholder: "https://telemetry.example.workers.dev/v1/report",
        "aria-label": t("telemetry.uploadEndpoint"),
        onKeyDown: event => { if (event.key === "Enter") event.currentTarget.blur() },
        onBlur: event => {
          const uploadEndpoint = event.currentTarget.value.trim()
          if (uploadEndpoint !== (settings.telemetry?.uploadEndpoint ?? "")) patch({ telemetry: { uploadEndpoint } })
        },
      }),
    ])

    return h("div", { className: "dsh-bb-card-body" }, [
      h("div", { key: "privacy-wrap", className: "dsh-bb-row", style: styles.row }, [
        h("p", { key: "privacy", style: { ...styles.hint, margin: 0 } }, t("telemetry.privacy")),
      ]),
      h(Toggle, {
        key: "enabled",
        labelKey: "telemetry.enabled",
        hintKey: "telemetry.enabled.hint",
        checked: settings.telemetry?.enabled ?? true,
        busy: busy || working !== "",
        onChange: value => patch({ telemetry: { enabled: value } }),
      }),
      h(Toggle, {
        key: "autoUpload",
        labelKey: "telemetry.autoUpload",
        hintKey: "telemetry.autoUpload.hint",
        checked: settings.telemetry?.autoUpload ?? false,
        busy: busy || working !== "",
        onChange: value => patch({ telemetry: { autoUpload: value } }),
      }),
      endpointEditor,
      h("div", { key: "actions-wrap", className: "dsh-bb-card-pad" }, [
        h("details", {
          key: "preview",
          style: styles.group,
          onToggle: event => {
            const open = event.currentTarget.open
            setPreviewOpen(open)
            if (open && working === "") void loadPreview()
          },
        }, [
          h("summary", { key: "summary", style: styles.label }, t("telemetry.preview")),
          preview === null
            ? h("p", { key: "loading", role: "status", style: styles.hint }, error === "" ? t("telemetry.preview.loading") : `${t("failed")} ${error}`)
            : h("pre", { key: "json", style: styles.mono }, JSON.stringify(preview, null, 2)),
        ]),
        h("div", { key: "buttons", style: styles.buttons }, [
          h("button", { key: "upload", type: "button", style: styles.button, disabled: busy || working !== "" || (settings.telemetry?.uploadEndpoint ?? "") === "", onClick: () => void upload() }, working === "upload" ? t("telemetry.uploading") : t("telemetry.upload")),
          h("button", { key: "clear", type: "button", className: "dsh-bb-danger", style: { ...styles.button, ...styles.dangerButton }, disabled: busy || working !== "", onClick: () => void clear() }, working === "clear" ? t("telemetry.clearing") : t("telemetry.clear")),
        ]),
        status !== "" ? h("p", { key: "status", role: "status", style: { ...styles.hint, margin: 0 } }, status) : null,
        error !== "" && preview !== null ? h("p", { key: "error", role: "alert", style: { ...styles.error, margin: 0 } }, `${t("failed")} ${error}`) : null,
      ]),
    ])
  }

  function detectActivePreset(settings) {
    const allowExecute = Boolean(settings.actions?.allowExecute)
    const allowDownload = Boolean(settings.actions?.allowDownload)
    const allowCredentialWrite = Boolean(settings.actions?.allowCredentialWrite)
    const allowRead = Boolean(settings.credentials?.allowRead)
    const agentFillOff = (settings.credentials?.agentPasswordFill ?? "off") === "off"
    const remoteOff = !settings.remoteView?.enabled
    if (!agentFillOff || !remoteOff) return "custom"
    if (!allowExecute && !allowDownload && !allowCredentialWrite && !allowRead) return "safe"
    if (!allowExecute && allowDownload && allowCredentialWrite && allowRead) return "compatible"
    if (allowExecute && allowDownload && allowCredentialWrite && allowRead) return "developer"
    return "custom"
  }

  function SettingsRoot() {
    useLocaleVersion()
    const t = translateNow
    const [rawSettings, setSettings] = useState(null)
    const [meta, setMeta] = useState({ path: "" })
    const [error, setError] = useState("")
    const [busy, setBusy] = useState(false)
    const [saved, setSaved] = useState(false)
    const [activeTab, setActiveTab] = useState("general")
    const [pendingPreset, setPendingPreset] = useState(null)
    const [pathCopied, setPathCopied] = useState(false)
    const saving = useRef(false)
    const savedTimer = useRef(null)
    const copiedTimer = useRef(null)
    const alive = useRef(true)

    const load = useCallback(() => {
      setError("")
      callSettings().then(data => {
        if (!alive.current) return
        setSettings(data.settings)
        setMeta({ path: data.path || "" })
      }).catch(failure => { if (alive.current) setError(String(failure && failure.message ? failure.message : failure)) })
    }, [])

    useEffect(() => {
      alive.current = true
      load()
      return () => { alive.current = false }
    }, [load])
    useEffect(() => () => {
      clearTimeout(savedTimer.current)
      clearTimeout(copiedTimer.current)
    }, [])

    const patch = useCallback(next => {
      if (saving.current) return
      saving.current = true
      clearTimeout(savedTimer.current)
      setSaved(false)
      setBusy(true)
      setError("")
      callSettings(next).then(data => {
        if (!alive.current) return
        setSettings(data.settings)
        setSaved(true)
        savedTimer.current = setTimeout(() => setSaved(false), 2000)
      }).catch(failure => { if (alive.current) setError(String(failure && failure.message ? failure.message : failure)) })
        .finally(() => {
          saving.current = false
          if (alive.current) setBusy(false)
        })
    }, [])

    if (rawSettings === null) {
      return h("div", { style: styles.wrap, className: "dsh-bb-settings" }, [
        error === "" ? h("p", { key: "l", role: "status", style: styles.lead }, t("loading")) : null,
        error !== "" ? h("p", { key: "e", style: styles.error }, `${t("failed")} ${error}`) : null,
        error !== "" ? h("button", { key: "retry", type: "button", style: styles.button, onClick: load }, t("retry")) : null,
      ])
    }

    const actionDefaults = rawSettings.actions === undefined
      ? { actions: { allowExecute: true, allowDownload: true, allowCredentialWrite: true } }
      : {}
    const settings = {
      ...rawSettings,
      ...actionDefaults,
      telemetry: { enabled: true, uploadEndpoint: "", ...(rawSettings.telemetry ?? {}) },
    }

    const card = (key, iconName, title, children, { padded = false, headerExtra = null } = {}) => h("section", { key, className: "dsh-bb-card" }, [
      h("div", { key: "head", className: "dsh-bb-card-head" }, [
        h("span", { key: "icon", className: "dsh-bb-card-icon" }, icon(iconName, 14)),
        h("h3", { key: "title", className: "dsh-bb-card-title" }, title),
        headerExtra ? h("span", { key: "extra", style: { marginLeft: "auto" } }, headerExtra) : null,
      ]),
      h("div", { key: "body", className: padded ? "dsh-bb-card-pad" : "dsh-bb-card-body" }, children),
    ])

    const toggle = (group, key, labelKey = group + "." + key, hintKey) => h(Toggle, {
      key,
      labelKey,
      hintKey,
      checked: settings[group]?.[key] ?? (group === "cookies" && key === "persist"),
      busy,
      onChange: value => patch({ [group]: { [key]: value } }),
    })

    const selector = (labelKey, value, optionsList, onChange, hintKey) => h("div", {
      key: labelKey,
      className: "dsh-bb-row",
      style: styles.row,
    }, [
      h("span", { key: "text", style: styles.label }, [
        h("span", { key: "label" }, t(labelKey)),
        hintKey ? h("span", { key: "hint", style: styles.hint }, t(hintKey)) : null,
      ]),
      h(Dropdown, { key: "select", label: t(labelKey), value, options: optionsList, disabled: busy, onChange }),
    ])

    const options = (prefix, values) => values.map(value => ({ value, label: t(prefix + value) }))

    const proxyEditor = h("div", { key: "network.webFetchProxyUrl", className: "dsh-bb-row dsh-bb-row-stack", style: { ...styles.row, flexDirection: "column", alignItems: "stretch", gap: "8px" } }, [
      h("span", { key: "text", style: styles.label }, [
        h("span", { key: "label" }, t("network.webFetchProxyUrl")),
        h("span", { key: "hint", style: styles.hint }, t("network.webFetchProxyUrl.hint")),
      ]),
      h("input", {
        key: "input",
        type: "text",
        className: "dsh-bb-input",
        defaultValue: settings.network?.webFetchProxyUrl ?? "",
        disabled: busy,
        placeholder: "http://proxy.example:8080",
        "aria-label": t("network.webFetchProxyUrl"),
        onKeyDown: event => { if (event.key === "Enter") event.currentTarget.blur() },
        onBlur: event => {
          const webFetchProxyUrl = event.currentTarget.value.trim()
          if (webFetchProxyUrl !== (settings.network?.webFetchProxyUrl ?? "")) patch({ network: { webFetchProxyUrl } })
        },
      }),
    ])

    const extensionEditor = h("div", { key: "downloads.allowedExtensions", className: "dsh-bb-row dsh-bb-row-stack", style: { ...styles.row, flexDirection: "column", alignItems: "stretch", gap: "8px" } }, [
      h("span", { key: "text", style: styles.label }, [
        h("span", { key: "label" }, t("downloads.allowedExtensions")),
        h("span", { key: "hint", style: styles.hint }, t("downloads.allowedExtensions.hint")),
      ]),
      h("input", {
        key: "input",
        type: "text",
        className: "dsh-bb-input",
        defaultValue: (settings.downloads?.allowedExtensions ?? []).join(", "),
        disabled: busy,
        "aria-label": t("downloads.allowedExtensions"),
        onKeyDown: event => { if (event.key === "Enter") event.currentTarget.blur() },
        onBlur: event => {
          const allowedExtensions = [...new Set(event.currentTarget.value.split(/[\s,;]+/).map(value => value.trim().toLowerCase().replace(/^\.+/, "")).filter(Boolean))]
          if (allowedExtensions.join(",") !== (settings.downloads?.allowedExtensions ?? []).join(",")) patch({ downloads: { allowedExtensions } })
        },
      }),
    ])

    const systemBrowser = ["chrome", "edge"].includes(settings.browser.channel)
    const pluginOwnedProfile = settings.browser.channel === "electron"
      || (systemBrowser && settings.browser.systemProfile === "plugin")
    const activePreset = detectActivePreset(settings)

    const confirmApplyPreset = preset => {
      const developer = preset === "developer"
      const compatible = preset === "compatible" || developer
      setPendingPreset(null)
      patch({
        actions: { allowExecute: developer, allowDownload: compatible, allowCredentialWrite: compatible },
        credentials: { allowRead: compatible, agentPasswordFill: "off" },
        remoteView: { enabled: false },
      })
    }

    const tabs = [
      { id: "general", icon: "gear", label: tt("settings.tab.general", "General") },
      { id: "permissions", icon: "shield", label: tt("settings.tab.permissions", "Permissions") },
      { id: "passwords", icon: "key", label: tt("settings.tab.passwords", "Passwords & 2FA") },
      { id: "advanced", icon: "sliders", label: t("settings.advanced") },
    ]

    const tabBar = h("div", {
      key: "tabs",
      className: "dsh-bb-tabs",
      role: "tablist",
      "aria-label": tt("settings.tabs.label", "Settings sections"),
    }, tabs.map((tab, index) => h("button", {
      key: tab.id,
      type: "button",
      role: "tab",
      className: "dsh-bb-tab",
      "data-tab": tab.id,
      "aria-selected": activeTab === tab.id,
      tabIndex: activeTab === tab.id ? 0 : -1,
      onClick: () => setActiveTab(tab.id),
      onKeyDown: event => {
        const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
        if (delta === 0) return
        event.preventDefault()
        const next = tabs[(index + delta + tabs.length) % tabs.length].id
        setActiveTab(next)
        event.currentTarget.closest('[role="tablist"]')?.querySelector(`[data-tab="${next}"]`)?.focus()
      },
    }, [
      icon(tab.icon, 14),
      h("span", { key: "label", className: "dsh-bb-tab-label" }, tab.label),
    ])))

    const copyPath = async () => {
      if (!meta.path || typeof navigator.clipboard?.writeText !== "function") return
      try {
        await navigator.clipboard.writeText(meta.path)
      } catch {
        return
      }
      setPathCopied(true)
      clearTimeout(copiedTimer.current)
      copiedTimer.current = setTimeout(() => setPathCopied(false), 1600)
    }

    const generalPanel = [
      card("engine", "globe", tt("settings.card.engine", "Browser Engine"), [
        selector(
          "browser.channel",
          settings.browser.channel === "bundled" || settings.browser.channel === "auto" ? "sidebar" : settings.browser.channel,
          options("browser.", ["sidebar", "electron", "chrome", "edge"]),
          channel => patch({ browser: { channel } }),
        ),
        systemBrowser ? selector(
          "browser.systemProfile",
          settings.browser.systemProfile ?? "user",
          options("browser.mode.", ["user", "plugin"]),
          systemProfile => patch({ browser: { systemProfile } }),
        ) : null,
        systemBrowser && settings.browser.systemProfile === "plugin" ? selector(
          "browser.headless",
          settings.browser.headless ?? "auto",
          options("browser.headless.", ["auto", "windowed", "headless"]),
          headless => patch({ browser: { headless } }),
          "browser.headless.hint",
        ) : null,
        systemBrowser && settings.browser.systemProfile === "plugin" ? h("label", {
          key: "cacheLimit", className: "dsh-bb-row", style: { ...styles.row, flexWrap: "wrap" },
        }, [
          h("span", { key: "text", style: styles.label }, [
            tt("storage.limit", "Disk cache target"),
            h("span", { key: "hint", style: styles.hint }, "1–2047 MB · " + t("browser.headless.hint")),
          ]),
          h("span", { key: "value", style: { ...styles.row, gap: 6, marginInlineStart: "auto" } }, [
            h("input", {
              key: settings.browser.cacheLimitMB ?? 512, type: "number", min: 1, max: 2047, step: 1, required: true,
              defaultValue: settings.browser.cacheLimitMB ?? 512, disabled: busy,
              style: { ...styles.button, width: 90, textAlign: "end", cursor: "text" },
              onKeyDown: event => {
                if (event.key === "Escape") event.currentTarget.value = String(settings.browser.cacheLimitMB ?? 512)
                if (event.key === "Enter" || event.key === "Escape") { event.preventDefault(); event.currentTarget.blur() }
              },
              onBlur: event => {
                const input = event.currentTarget
                if (!input.checkValidity()) { input.value = String(settings.browser.cacheLimitMB ?? 512); return }
                if (input.valueAsNumber !== (settings.browser.cacheLimitMB ?? 512)) patch({ browser: { cacheLimitMB: input.valueAsNumber } })
              },
            }), "MB",
          ]),
        ]) : null,
        systemBrowser && settings.browser.systemProfile === "plugin" && settings.cookies.persist
          ? h(ProfileStorage, { key: "storage-" + settings.browser.channel, channel: settings.browser.channel }) : null,
        // Issue #503: opt-in challenge handoff (dsh_browser_handoff), off by default.
        toggle("browser", "allowHandoff", "browser.allowHandoff", "browser.allowHandoff.hint"),
      ]),
      card("ui.title", "layout", t("ui.title"), [
        toggle("ui", "quiet", "ui.quiet", "ui.quiet.hint"),
        toggle("ui", "autoExpandOnce"),
        toggle("ui", "closeWithSession"),
        toggle("ui", "virtualCursor"),
        toggle("remoteView", "enabled", "remoteView.enabled", "remoteView.enabled.hint"),
      ]),
      card("session", "database", tt("settings.card.session", "Session & History"), [
        toggle("history", "enabled"),
        pluginOwnedProfile ? toggle("cookies", "persist", "browser.profile", "browser.profile.hint") : null,
      ]),
    ]

    const permissionsPanel = [
      card(
        "presets",
        "shield",
        t("presets.title"),
        [
          h("div", { key: "seg", className: "dsh-bb-preset-seg", role: "group", "aria-label": t("presets.title") }, ["safe", "compatible", "developer"].map(preset => h("button", {
            key: preset,
            type: "button",
            className: "dsh-bb-preset-btn",
            "data-preset": preset,
            "aria-pressed": activePreset === preset,
            disabled: busy,
            onClick: () => setPendingPreset(preset === activePreset ? null : preset),
          }, t(`presets.${preset}`)))),
          h("p", { key: "hint", style: { ...styles.hint, margin: 0 } }, t("presets.hint")),
          pendingPreset !== null ? h("div", { key: "confirm", className: "dsh-bb-inline-confirm", role: "region" }, [
            h("span", { key: "msg" }, t(`presets.${pendingPreset}.confirm`)),
            h("span", { key: "btns", className: "dsh-bb-inline-confirm-actions" }, [
              h("button", { key: "apply", type: "button", style: styles.primaryButton, disabled: busy, onClick: () => confirmApplyPreset(pendingPreset) }, tt("presets.apply", "Apply")),
              h("button", { key: "cancel", type: "button", style: styles.button, disabled: busy, onClick: () => setPendingPreset(null) }, t("passwords.cancel")),
            ]),
          ]) : null,
        ],
        {
          padded: true,
          headerExtra: activePreset === "custom" ? h("span", { className: "dsh-bb-custom-badge" }, tt("presets.custom", "Custom")) : null,
        },
      ),
      card("actions.title", "sliders", t("actions.title"), [
        toggle("actions", "allowExecute", "actions.allowExecute", "actions.allowExecute.hint"),
        toggle("actions", "allowDownload"),
        toggle("credentials", "allowRead"),
        h(Toggle, {
          key: "agentPasswordFill",
          labelKey: "credentials.agentPasswordFill",
          hintKey: "credentials.agentPasswordFill.hint",
          checked: settings.credentials?.agentPasswordFill === "confirm",
          busy,
          onChange: value => patch({ credentials: { agentPasswordFill: value ? "confirm" : "off" } }),
        }),
        toggle("actions", "allowCredentialWrite", "actions.allowCredentialWrite", "actions.allowCredentialWrite.hint"),
      ]),
      card("downloads-network", "download", `${t("downloads.title")} & ${t("network.title")}`, [
        toggle("downloads", "allowExecutables", "downloads.allowExecutables", "downloads.allowExecutables.hint"),
        extensionEditor,
        toggle("network", "webFetchAllowPrivateNetwork", "network.webFetchAllowPrivateNetwork", "network.webFetchAllowPrivateNetwork.hint"),
        proxyEditor,
      ]),
    ]

    const passwordsPanel = [
      card("vault", "key", t("passwords.title"), [
        h(CredentialsSettings, { key: "password-manager" }),
      ], { padded: true }),
      card("vault-security", "shield", tt("settings.card.vaultSecurity", "Vault Security & Cookies"), [
        selector(
          "credentials.keyProtection",
          settings.credentials?.keyProtection ?? "auto",
          options("credentials.keyProtection.", ["auto", "os-required", "file-key"]),
          keyProtection => patch({ credentials: { keyProtection } }),
          "credentials.keyProtection.hint",
        ),
        h("div", { key: "cookie-pad", className: "dsh-bb-card-pad" }, [
          h(CookieDiagnostics, { key: "cookie-diagnostics" }),
        ]),
      ]),
    ]

    const advancedPanel = [
      card("host-vision", "sliders", tt("settings.card.hostVision", "Host Integration & Vision"), [
        h("div", { key: "patch-wrap", className: "dsh-bb-card-pad" }, [
          h(HostPatchControls, { key: "host-patch" }),
        ]),
        selector("vision.strategy", settings.vision.strategy, [
          { value: "auto", label: t("vision.auto") },
          { value: "nonVisual", label: t("vision.nonVisual") },
        ], strategy => patch({ vision: { strategy } })),
        toggle("audit", "persist", "audit.persist", "audit.persist.hint"),
      ]),
      settings.delivery ? card("delivery.title", "download", t("delivery.title"), [
        h(DeliverySettings, {
          key: JSON.stringify(settings.delivery),
          delivery: settings.delivery,
          busy,
          onSave: delivery => patch({ delivery }),
        }),
      ], { padded: true }) : null,
      card("telemetry", "activity", t("telemetry.title"), [
        h(TelemetryDiagnostics, { key: "telemetry", settings, busy, patch }),
      ]),
      meta.path !== "" ? card("config-path", "file", t("settings.details"), [
        h("div", { key: "path-box", className: "dsh-bb-path-box" }, [
          h("code", { key: "path", className: "dsh-bb-path-code" }, meta.path),
          h("button", { key: "copy", type: "button", style: styles.button, onClick: copyPath }, [
            pathCopied ? tt("settings.copied", "Copied") : tt("settings.copyPath", "Copy"),
          ]),
        ]),
      ], { padded: true }) : null,
    ]

    const tabPanels = [
      ["general", generalPanel],
      ["permissions", permissionsPanel],
      ["passwords", passwordsPanel],
      ["advanced", advancedPanel],
    ]

    const toastVisible = busy || saved || error !== ""
    const toastState = error !== "" ? "error" : saved ? "saved" : "saving"
    const toast = toastVisible ? h("div", {
      key: "toast",
      className: "dsh-bb-toast",
      "data-state": toastState,
      role: error !== "" ? "alert" : "status",
    }, [
      h("span", { key: "icon", className: "dsh-bb-toast-icon" }, icon(error !== "" ? "alert" : "check", 15)),
      h("span", { key: "msg" }, error !== "" ? `${t("failed")} ${error}` : t(busy ? "settings.saving" : "saved")),
      error !== "" ? h("button", { key: "retry", type: "button", style: styles.button, onClick: load }, t("retry")) : null,
      error !== "" ? h("button", { key: "close", type: "button", className: "dsh-bb-toast-dismiss", "aria-label": t("passwords.cancel"), onClick: () => setError("") }, "×") : null,
    ]) : null

    return h("div", { style: styles.wrap, className: "dsh-bb-settings" }, [
      h(HealthBanner, {
        key: "health",
        channel: settings.browser.channel,
        systemProfile: settings.browser.systemProfile ?? "user",
        onChooseCarrier: channel => patch({ browser: { channel } }),
        onPatch: patch,
      }),
      tabBar,
      ...tabPanels.map(([id, content]) => h("div", {
        key: "panel-" + id,
        className: "dsh-bb-tabpanel",
        role: "tabpanel",
        "data-panel": id,
        hidden: activeTab !== id,
        style: styles.wrap,
      }, content)),
      toast,
    ])
  }

  return { CompatibilityReport, SettingsRoot }
}
