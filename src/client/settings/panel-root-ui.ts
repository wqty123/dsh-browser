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
  TELEMETRY_PREVIEW_ROUTE,
  TELEMETRY_UPLOAD_ROUTE,
} from '../../../assets/browser-policy.mjs'

export function createPanelRoot({
  h,
  useCallback,
  useEffect,
  useRef,
  useState,
  useLocaleVersion,
  getTranslate,
  getCurrentLocale,
  callSettings,
  controls,
  sections,
  styles,
}) {
  const { Dropdown, Toggle, HostPatchControls, Readiness } = controls
  const { DeliverySettings, CookieDiagnostics, CredentialsSettings, References } = sections
  const translateNow = key => getTranslate()(key)
function CompatibilityReport({ onChooseCarrier, onPatch } = {}) {
  useLocaleVersion()
  const t = translateNow
  const tt = (key, fallback) => {
    const value = t(key)
    return value === key ? fallback : value
  }
  const [report, setReport] = useState(null)
  const [error, setError] = useState("")
  const [unsupported, setUnsupported] = useState(false)
  const alive = useRef(true)

  const read = useCallback(async () => {
    try {
      const response = await fetch(COMPAT_REPORT_ROUTE, { headers: { accept: "application/json" } })
      if (response.status === 404) {
        if (alive.current) { setUnsupported(true); setReport(null); setError("") }
        return
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      if (!alive.current) return
      setUnsupported(false)
      setReport(data && data.report ? data.report : null)
      setError("")
    } catch (failure) {
      if (!alive.current) return
      setError(String(failure && failure.message ? failure.message : failure))
    }
  }, [])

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
        // The clean-install compatibility action uses the same armed-worker handoff as the
        // readiness control: on Windows the official menu must open after acceptance, or the
        // helper waits for a Quit item that never appears.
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
    actions.length > 0 ? h("div", { key: "actions", style: { display: "flex", gap: "8px", flexWrap: "wrap", padding: "8px 0" } }, actions.map(action => h("button", {
      key: action.id,
      type: "button",
      style: styles.button,
      title: tt(action.detailKey, action.detailKey),
      onClick: () => runAction(action),
    }, tt(action.labelKey, action.id)))) : null,
    h("p", { key: "registration", style: styles.hint }, tt("compat.registrationNotice", "Tool registration updates automatically after Agent permission or browser carrier settings change. Rechecking still refreshes host/carrier facts that settings do not control.")),
    h("button", { key: "refresh", type: "button", style: styles.button, onClick: () => void read() }, tt("compat.recheck", "Recheck")),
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

  const endpointEditor = h("div", { key: "endpoint", className: "dsh-bb-row", style: styles.row }, [
    h("span", { key: "text", style: styles.label }, [
      h("span", { key: "label" }, t("telemetry.uploadEndpoint")),
      h("span", { key: "hint", style: styles.hint }, t("telemetry.uploadEndpoint.hint")),
    ]),
    h("input", {
      key: "input",
      type: "url",
      style: styles.input,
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

  return h("section", { style: styles.group }, [
    h("h3", { key: "title", style: styles.groupTitle }, t("telemetry.title")),
    h("p", { key: "privacy", style: styles.hint }, t("telemetry.privacy")),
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
      h("button", { key: "clear", type: "button", style: styles.button, disabled: busy || working !== "", onClick: () => void clear() }, working === "clear" ? t("telemetry.clearing") : t("telemetry.clear")),
    ]),
    status !== "" ? h("p", { key: "status", role: "status", style: styles.hint }, status) : null,
    error !== "" && preview !== null ? h("p", { key: "error", role: "alert", style: styles.error }, `${t("failed")} ${error}`) : null,
  ])
}

function SettingsRoot() {
  useLocaleVersion()
  const t = translateNow
  const [rawSettings, setSettings] = useState(null)
  const [meta, setMeta] = useState({ path: "" })
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  // The main panel is the carrier switch plus CDP readiness — CDP is the baseline that needs no
  // installation. The extension (drive the user's own browser) is an optional control that lives
  // in Advanced settings and only renders while that section is open.
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const saving = useRef(false)
  const savedTimer = useRef(null)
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
  useEffect(() => () => clearTimeout(savedTimer.current), [])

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
      savedTimer.current = setTimeout(() => setSaved(false), 1800)
    }).catch(failure => { if (alive.current) setError(String(failure && failure.message ? failure.message : failure)) })
      .finally(() => {
        saving.current = false
        if (alive.current) setBusy(false)
      })
  }, [])

  if (rawSettings === null) {
    return h("div", { style: styles.wrap }, [
      error === "" ? h("p", { key: "l", role: "status", style: styles.lead }, t("loading")) : null,
      error !== "" ? h("p", { key: "e", style: styles.error }, `${t("failed")} ${error}`) : null,
      error !== "" ? h("button", { key: "retry", type: "button", style: styles.button, onClick: load }, t("retry")) : null,
    ])
  }

  // A document served by an OLDER host has no `actions` section — which is exactly the state
  // an update leaves behind when the host has not been restarted yet (the client bundle is
  // read at request time, the host's code at startup). Rendering `settings.actions.allowExecute`
  // off that threw, and the throw took the whole panel with it: the section did not merely show
  // stale values, it refused to open. Fill the gap with the defaults an older host behaves by,
  // which is also the honest reading — it has no such switch, so "on" is what it does.
  const actionDefaults = rawSettings.actions === undefined
    ? { actions: { allowExecute: true, allowDownload: true, allowCredentialWrite: true } }
    : {}
  const settings = {
    ...rawSettings,
    ...actionDefaults,
    telemetry: { enabled: true, uploadEndpoint: "", ...(rawSettings.telemetry ?? {}) },
  }

  const toggle = (group, key, labelKey = group + "." + key, hintKey) => h(Toggle, {
    key,
    labelKey,
    hintKey,
    checked: settings[group]?.[key] ?? (group === "cookies" && key === "persist"),
    busy,
    onChange: value => patch({ [group]: { [key]: value } }),
  })
  const selector = (labelKey, value, options, onChange, hintKey) => h("div", {
    key: labelKey,
    className: "dsh-bb-row",
    style: styles.row,
  }, [
    h("span", { key: "text", style: styles.label }, [
      h("span", { key: "label" }, t(labelKey)),
      hintKey ? h("span", { key: "hint", style: styles.hint }, t(hintKey)) : null,
    ]),
    h(Dropdown, { key: "select", label: t(labelKey), value, options, disabled: busy, onChange }),
  ])
  const options = (prefix, values) => values.map(value => ({ value, label: t(prefix + value) }))
  const proxyEditor = h("div", { key: "network.webFetchProxyUrl", className: "dsh-bb-row", style: styles.row }, [
    h("span", { key: "text", style: styles.label }, [
      h("span", { key: "label" }, t("network.webFetchProxyUrl")),
      h("span", { key: "hint", style: styles.hint }, t("network.webFetchProxyUrl.hint")),
    ]),
    h("input", {
      key: "input",
      type: "text",
      style: styles.input,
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
  const extensionEditor = h("div", { key: "downloads.allowedExtensions", className: "dsh-bb-row", style: styles.row }, [
    h("span", { key: "text", style: styles.label }, [
      h("span", { key: "label" }, t("downloads.allowedExtensions")),
      h("span", { key: "hint", style: styles.hint }, t("downloads.allowedExtensions.hint")),
    ]),
    h("input", {
      key: "input",
      type: "text",
      style: styles.input,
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
  const section = (titleKey, children) => h("section", { key: titleKey, style: styles.group }, [
    h("h3", { key: "title", style: styles.groupTitle }, t(titleKey)),
    ...children,
  ])
  const systemBrowser = ["chrome", "edge"].includes(settings.browser.channel)
  const pluginOwnedProfile = settings.browser.channel === "electron"
    || (systemBrowser && settings.browser.systemProfile !== "user")
  const applyPreset = preset => {
    if (typeof window.confirm === "function" && !window.confirm(t(`presets.${preset}.confirm`))) return
    const developer = preset === "developer"
    const compatible = preset === "compatible" || developer
    patch({
      actions: { allowExecute: developer, allowDownload: compatible, allowCredentialWrite: compatible },
      credentials: { allowRead: compatible, agentPasswordFill: "off" },
      remoteView: { enabled: false },
    })
  }
  const presetRow = h("div", { key: "presets", className: "dsh-bb-row", style: styles.row }, [
    h("span", { key: "text", style: styles.label }, [
      h("span", { key: "label" }, t("presets.title")),
      h("span", { key: "hint", style: styles.hint }, t("presets.hint")),
    ]),
    h("span", { key: "buttons", style: { display: "flex", gap: "6px", flexWrap: "wrap" } }, ["safe", "compatible", "developer"].map(preset => h("button", {
      key: preset,
      type: "button",
      style: styles.button,
      disabled: busy,
      onClick: () => applyPreset(preset),
    }, t(`presets.${preset}`)))),
  ])

  return h("div", { style: styles.wrap, className: "dsh-bb-settings" }, [
    selector("browser.channel", settings.browser.channel === "bundled" || settings.browser.channel === "auto" ? "sidebar" : settings.browser.channel,
      options("browser.", ["sidebar", "electron", "chrome", "edge"]),
      channel => patch({ browser: { channel } })),
    h(Readiness, { key: "readiness-" + settings.browser.channel + "-" + settings.browser.systemProfile, channel: settings.browser.channel, experimental: advancedOpen }),
    h(CompatibilityReport, { key: "compatibility", onChooseCarrier: channel => patch({ browser: { channel } }), onPatch: patch }),
    section("ui.title", [
      toggle("ui", "quiet", "ui.quiet", "ui.quiet.hint"),
      toggle("ui", "autoExpandOnce"),
      toggle("ui", "closeWithSession"),
      toggle("ui", "virtualCursor"),
      toggle("remoteView", "enabled", "remoteView.enabled", "remoteView.enabled.hint"),
    ]),
    section("actions.title", [
      presetRow,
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
    h("details", { key: "advanced", style: styles.group, onToggle: event => setAdvancedOpen(event.currentTarget.open) }, [
      h("summary", { key: "title", style: styles.groupTitle }, t("settings.advanced")),
      // The host patch is a maintenance surface, not a daily control: it lives here with the other
      // optional plumbing, and it renders nothing when there is nothing actionable.
      h(HostPatchControls, { key: "host-patch" }),
      section("passwords.title", [h(CredentialsSettings, { key: "password-manager" }), h(CookieDiagnostics, { key: "cookie-diagnostics" })]),
      advancedOpen && systemBrowser ? selector("browser.systemProfile", settings.browser.systemProfile ?? "plugin",
        options("browser.mode.", ["plugin", "user"]), systemProfile => patch({ browser: { systemProfile } })) : null,
      toggle("history", "enabled"),
      toggle("audit", "persist", "audit.persist", "audit.persist.hint"),
      selector("vision.strategy", settings.vision.strategy, [
        { value: "auto", label: t("vision.auto") },
        { value: "nonVisual", label: t("vision.nonVisual") },
      ], strategy => patch({ vision: { strategy } })),
      selector("credentials.keyProtection", settings.credentials?.keyProtection ?? "auto",
        options("credentials.keyProtection.", ["auto", "os-required", "file-key"]),
        keyProtection => patch({ credentials: { keyProtection } }), "credentials.keyProtection.hint"),
      pluginOwnedProfile ? toggle("cookies", "persist", "browser.profile", "browser.profile.hint") : null,
      section("network.title", [
        toggle("network", "webFetchAllowPrivateNetwork", "network.webFetchAllowPrivateNetwork", "network.webFetchAllowPrivateNetwork.hint"),
        proxyEditor,
      ]),
      h(TelemetryDiagnostics, { key: "telemetry", settings, busy, patch }),
      section("downloads.title", [
        toggle("downloads", "allowExecutables", "downloads.allowExecutables", "downloads.allowExecutables.hint"),
        extensionEditor,
      ]),
      systemBrowser && settings.browser.systemProfile !== "user" ? selector("browser.headless", settings.browser.headless ?? "auto",
        options("browser.headless.", ["auto", "windowed", "headless"]),
        headless => patch({ browser: { headless } }), "browser.headless.hint") : null,
      settings.delivery ? section("delivery.title", [
        h(DeliverySettings, {
          key: JSON.stringify(settings.delivery),
          delivery: settings.delivery,
          busy,
          onSave: delivery => patch({ delivery }),
        }),
      ]) : null,
      meta.path !== "" ? h("p", { key: "path", style: styles.pathLine }, t("settings.details") + " · " + meta.path) : null,
    ]),
    h("div", { key: "status", style: styles.status, role: "status" }, [
      busy || saved ? h("span", { key: "s" }, t(busy ? "settings.saving" : "saved")) : null,
      error !== "" ? h("span", { key: "e", style: styles.error }, ` ${t("failed")} ${error} `) : null,
      error !== "" ? h("button", { key: "r", type: "button", style: styles.button, onClick: load }, t("retry")) : null,
    ]),
  ])
}

// ===========================================================================
// Conversation panel service: the one place a sidebar panel is opened.
//
// The shell mounts one right sidebar per conversation, and DSH's own sidebar
// browser keeps that conversation's tabs and its webview guest inside it.
// `ctx.sidebarRight.openTab` acts on the conversation the shell is SHOWING
// (`mounted`), so every path that simulated a shortcut or clicked a card put
// the page into whichever conversation the human happened to be reading —
// that is the cross-conversation bleed, and it is a property of the path, not
// an accident of it.
//
// `openTabIn(sessionId, …)` is the same navigation aimed at a NAMED
// conversation, and it works for one that is not on screen. This service is
// the only caller; the plugin's host half reaches it by evaluating
// `globalThis.__dshBuiltinBrowser.openPanel(...)` inside the shell window, so
// no input event, no key dispatch and no element click is involved.
//
// Guest identity is read from the panel's own `<webview>` and only inside the
// subtree found for THAT conversation — never from the first match in the
// document, which belongs to somebody else's panel.
// ===========================================================================

/** The conversation a sidebar element belongs to, read off its React fiber. */

  return { CompatibilityReport, SettingsRoot }
}
