import { compatUserAction } from '../../compat/user-actions.ts'
import { createTotpCode } from './credentials-totp-code.ts'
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

export function createPanelSections({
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
  styles,
}) {
  const { Dropdown, Toggle } = controls
  const translateNow = key => getTranslate()(key)
  const TotpCode = createTotpCode({ h, useEffect, useState })
  const ROUTE = SETTINGS_ROUTE
function DeliverySettings({ delivery, busy, onSave }) {
  const t = translateNow
  const [invalid, setInvalid] = useState(false)
  const [onFail, setOnFail] = useState(delivery?.onFail ?? "keep-local")
  useEffect(() => { setOnFail(delivery?.onFail ?? "keep-local") }, [delivery?.onFail])
  const toolPattern = /^[A-Za-z0-9_.-]+$/
  const submit = event => {
    event.preventDefault()
    const fields = event.currentTarget.elements
    const tool = fields.namedItem("tool").value.trim()
    const onFail = fields.namedItem("onFail").value
    const rules = fields.namedItem("sites").value.split("\n").filter(line => line.trim() !== "")
    const entries = rules.map(line => line.split("=").map(value => value.trim()))
    let args
    try {
      args = JSON.parse(fields.namedItem("args").value)
    } catch {
      setInvalid(true)
      return
    }
    if ((tool !== "" && !toolPattern.test(tool))
      || args === null || typeof args !== "object" || Array.isArray(args)
      || Object.values(args).some(value => typeof value !== "string")
      || entries.some(entry => entry.length !== 2 || !/^[A-Za-z0-9.-]+$/.test(entry[0]) || !toolPattern.test(entry[1]))) {
      setInvalid(true)
      return
    }
    const sites = Object.fromEntries(entries.map(([host, name]) => [host.toLowerCase(), name]))
    if (Object.keys(sites).length !== entries.length) {
      setInvalid(true)
      return
    }
    setInvalid(false)
    onSave({ tool, args, onFail, sites })
  }
  const field = (name, control) => h("label", { key: name, style: styles.label }, [
    h("span", { key: "label" }, t("delivery." + name)),
    control,
    name === "args" ? h("span", { key: "hint", style: styles.hint }, t("delivery.args.hint")) : null,
  ])
  return h("form", { onSubmit: submit }, [
    h("fieldset", { key: "fields", disabled: busy, style: { border: 0, margin: 0, padding: 0, display: "grid", gap: "10px" } }, [
      field("tool", h("input", { key: "control", name: "tool", className: "dsh-bb-input", defaultValue: delivery?.tool ?? "", placeholder: "lark_drive_upload" })),
      field("args", h("textarea", { key: "control", name: "args", className: "dsh-bb-input", rows: 3, defaultValue: JSON.stringify(delivery?.args ?? { file_path: "{path}" }, null, 2) })),
      field("onFail", h("span", { key: "control", className: "dsh-bb-delivery-failure" }, [
        h("input", { key: "value", type: "hidden", name: "onFail", value: onFail }),
        h(Dropdown, { key: "dropdown", label: t("delivery.onFail"), value: onFail, disabled: busy, onChange: setOnFail, options: [
          { value: "keep-local", label: t("delivery.onFail.keep") },
          { value: "stop", label: t("delivery.onFail.stop") },
        ] }),
      ])),
      field("sites", h("textarea", { key: "control", name: "sites", className: "dsh-bb-input", rows: 3, defaultValue: Object.entries(delivery?.sites ?? {}).map(([host, tool]) => host + "=" + tool).join("\n") })),
      h("div", { key: "actions" }, h("button", { type: "submit", style: styles.button }, t("delivery.save"))),
    ]),
    invalid ? h("p", { key: "error", role: "alert", style: styles.error }, t("delivery.invalid")) : null,
  ])
}

function announceCredentialsChanged() {
  try {
    if (typeof BroadcastChannel === "undefined") return
    const channel = new BroadcastChannel("dsh-browser:credentials-changed")
    channel.postMessage("changed")
    channel.close()
  } catch { /* Settings still saves when the host lacks BroadcastChannel. */ }
}

/** Metadata-only login-state diagnostics for the proxied web guest sidebar. */
function CookieDiagnostics() {
  const t = translateNow
  const [result, setResult] = useState(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  const submit = event => {
    event.preventDefault()
    const input = event.currentTarget.elements.namedItem("cookieOrigin")
    const origin = input.value.trim()
    if (busy || origin === "") return
    setBusy(true)
    setError("")
    setResult(null)
    fetch(COOKIE_STATUS_ROUTE + "?origin=" + encodeURIComponent(origin), { headers: { accept: "application/json" } })
      .then(async response => {
        const data = await response.json().catch(() => ({}))
        if (!response.ok || data.ok !== true) throw new Error(data.error || `HTTP ${response.status}`)
        setResult(data)
      })
      .catch(failure => setError(String(failure && failure.message ? failure.message : failure)))
      .finally(() => setBusy(false))
  }

  const status = result?.status
  const carrier = result?.carrier
  const carrierStatus = carrier?.status
  const assessment = result?.assessment
  return h("details", { key: "cookie-diagnostics", style: { marginTop: "12px" } }, [
    h("summary", { key: "title" }, t("cookies.title")),
    h("p", { key: "hint", style: styles.hint }, t("cookies.hint")),
    h("form", { key: "form", onSubmit: submit }, [
      h("label", { key: "field", style: styles.label }, [
        h("span", { key: "label" }, t("cookies.origin")),
        h("input", { key: "control", name: "cookieOrigin", className: "dsh-bb-input", required: true, placeholder: "https://example.com", autoComplete: "off" }),
      ]),
      h("button", { key: "check", type: "submit", style: styles.button, disabled: busy }, busy ? t("cookies.checking") : t("cookies.check")),
    ]),
    error !== "" ? h("p", { key: "error", role: "alert", style: styles.error }, error) : null,
    result !== null ? h("div", { key: "result", role: "status", style: styles.hint }, [
      h("p", { key: "state" }, t("cookies.state." + status.state)),
      h("p", { key: "counts" }, t("cookies.counts")
        .replace("{applicable}", String(status.applicable))
        .replace("{matching}", String(status.matching))
        .replace("{session}", String(status.session))
        .replace("{persistent}", String(status.persistent))
        .replace("{expired}", String(status.expired))),
      status.nearestExpiry ? h("p", { key: "expiry" }, t("cookies.nearestExpiry").replace("{time}", new Date(status.nearestExpiry).toLocaleString(getCurrentLocale()))) : null,
    ]) : null,
    result !== null && assessment !== undefined ? h("div", { key: "assessment", role: "status", style: styles.hint }, [
      h("p", { key: "state" }, t("cookies.assessment." + assessment.state)),
      assessment.detail !== undefined ? h("p", { key: "detail" }, t("cookies.assessment.detail." + assessment.detail)) : null,
      h("p", { key: "limitation" }, t("cookies.assessment.limitation." + assessment.limitation)),
    ]) : null,
    result !== null && carrier !== undefined ? h("div", { key: "carrier", role: "status", style: styles.hint }, [
      h("p", { key: "title" }, t("cookies.carrier.title")),
      carrier.coverage !== undefined ? h("p", { key: "coverage" }, t("cookies.carrier.coverage." + carrier.coverage)) : null,
      h("p", { key: "state" }, t("cookies.carrier.state." + carrier.state)),
      result.comparison !== undefined ? h("p", { key: "comparison" }, t("cookies.comparison." + result.comparison)) : null,
      carrierStatus !== undefined ? h("p", { key: "counts" }, t("cookies.counts")
        .replace("{applicable}", String(carrierStatus.applicable))
        .replace("{matching}", String(carrierStatus.matching))
        .replace("{session}", String(carrierStatus.session))
        .replace("{persistent}", String(carrierStatus.persistent))
        .replace("{expired}", String(carrierStatus.expired))) : null,
      carrierStatus?.nearestExpiry ? h("p", { key: "expiry" }, t("cookies.nearestExpiry").replace("{time}", new Date(carrierStatus.nearestExpiry).toLocaleString(getCurrentLocale()))) : null,
    ]) : null,
  ])
}

/** Account/password vault management. Metadata only is listed; passwords are write-only. */
function CredentialsSettings() {
  const t = translateNow
  const tt = (key, fallback) => {
    const value = t(key)
    return value === key ? fallback : value
  }
  const [items, setItems] = useState(null)
  const [protection, setProtection] = useState(null)
  const [audit, setAudit] = useState(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(null)
  const [formOpen, setFormOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState("all")
  const [passwordVisible, setPasswordVisible] = useState(false)
  useEffect(() => { setPasswordVisible(false) }, [editing?.id, formOpen])
  const alive = useRef(true)

  const load = useCallback(() => {
    setError("")
    fetch(CREDENTIALS_ROUTE + "?includeDeleted=1", { headers: { accept: "application/json" } })
      .then(async response => {
        const data = await response.json().catch(() => ({}))
        if (!response.ok || data.ok !== true) throw new Error(data.error || `HTTP ${response.status}`)
        if (!alive.current) return
        setItems(data.credentials || [])
        setProtection(data.protection || null)
        return fetch(CREDENTIALS_ROUTE, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ action: "audit" }),
        })
      }).then(async response => {
        if (response === undefined) return
        const data = await response.json().catch(() => ({}))
        if (response.ok && data.ok === true && alive.current) setAudit(data.audit)
      })
      .catch(failure => { if (alive.current) setError(String(failure && failure.message ? failure.message : failure)) })
  }, [])

  useEffect(() => {
    alive.current = true
    load()
    return () => { alive.current = false }
  }, [load])

  const submit = event => {
    event.preventDefault()
    const fields = event.currentTarget.elements
    const originField = fields.namedItem("origin")
    const origin = editing === null && originField !== null ? originField.value.trim() : editing?.origin ?? ""
    const username = fields.namedItem("username").value.trim()
    const password = fields.namedItem("password").value
    const note = fields.namedItem("note").value.trim()
    const totpSecret = fields.namedItem("totpSecret").value.trim()
    if (busy || origin === "" || username === "" || (editing === null && password === "")) return
    setBusy(true)
    setError("")
    const body = editing === null
      ? { action: "add", origin, username, password, note, totpSecret }
      : { action: "update", id: editing.id, username, note, ...(totpSecret === "" ? {} : { totpSecret }), ...(password === "" ? {} : { password }) }
    fetch(CREDENTIALS_ROUTE, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then(async response => {
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data.ok !== true) throw new Error(data.error || `HTTP ${response.status}`)
      if (!alive.current) return
      fields.namedItem("password").value = ""
      fields.namedItem("totpSecret").value = ""
      setEditing(null)
      setFormOpen(false)
      announceCredentialsChanged()
      load()
    }).catch(failure => { if (alive.current) setError(String(failure && failure.message ? failure.message : failure)) })
      .finally(() => { if (alive.current) setBusy(false) })
  }

  const credentialAction = (item, action, confirmKey) => {
    if (confirmKey !== undefined && !window.confirm(tt(confirmKey, confirmKey === "passwords.confirmDelete" ? "Delete the saved password for {account}?" : "Permanently delete this credential?").replace("{account}", `${item.username} · ${item.origin}`))) return
    setBusy(true)
    setError("")
    fetch(CREDENTIALS_ROUTE, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ action, id: item.id }),
    }).then(async response => {
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data.ok !== true) throw new Error(data.error || `HTTP ${response.status}`)
      announceCredentialsChanged()
      load()
    }).catch(failure => setError(String(failure && failure.message ? failure.message : failure)))
      .finally(() => setBusy(false))
  }

  const field = (name, control, hintKey) => h("label", { key: name, style: styles.label }, [
    h("span", { key: "label" }, tt("passwords." + name, name === "totpSecret" ? "2FA secret" : name[0].toUpperCase() + name.slice(1))),
    control,
    hintKey ? h("span", { key: "hint", style: styles.hint }, t(hintKey)) : null,
  ])

  const generatePassword = event => {
    const form = event.currentTarget.closest("form")
    const input = form?.elements.namedItem("password")
    if (input === null || input === undefined) return
    fetch(CREDENTIALS_ROUTE, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ action: "generate-password" }),
    }).then(async response => {
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data.ok !== true) throw new Error(data.error || `HTTP ${response.status}`)
      input.value = data.password
    }).catch(failure => setError(String(failure && failure.message ? failure.message : failure)))
  }

  const auditFlags = new Map((audit?.entries ?? []).map(row => [row.id, row.flags]))
  const insecure = item => {
    const flags = auditFlags.get(item.id)
    return flags !== undefined && (flags.weak || flags.reused || flags.insecureHttp)
  }
  const rows = items ?? []
  const activeRows = rows.filter(item => item.deletedAt === undefined)
  const searched = rows.filter(item => query.trim() === "" || `${item.username} ${item.origin} ${item.note ?? ""}`.toLowerCase().includes(query.trim().toLowerCase()))
  const visible = searched.filter(item => {
    if (filter === "deleted") return item.deletedAt !== undefined
    if (item.deletedAt !== undefined) return false
    if (filter === "totp") return item.hasTotp === true
    if (filter === "security") return insecure(item)
    return true
  })
  const counts = {
    all: activeRows.length,
    totp: activeRows.filter(item => item.hasTotp === true).length,
    security: activeRows.filter(item => insecure(item)).length,
    deleted: rows.filter(item => item.deletedAt !== undefined).length,
  }
  const pill = (name, label) => h("button", {
    key: name,
    type: "button",
    style: { ...styles.button, ...styles.filterPill, ...(filter === name ? styles.filterSelected : {}) },
    "aria-pressed": filter === name,
    onClick: () => setFilter(name),
  }, `${label} ${counts[name]}`)

  const levelCode = protection?.securityLevel || "file-only"
  return h("div", { key: "passwords" }, [
    protection?.backend ? h("p", { key: "protection", role: "status", style: styles.hint }, t("passwords.protection").replace("{backend}", protection.displayName || protection.backend).replace("{level}", tt("passwords.security." + levelCode, levelCode))) : null,
    items === null && error === "" ? h("p", { key: "loading", role: "status", style: styles.hint }, t("loading")) : null,
    error !== "" ? h("p", { key: "error", role: "alert", style: styles.error }, error) : null,
    h("div", { key: "toolbar", style: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", margin: "8px 0 10px" } }, [
      h("input", {
        key: "search",
        className: "dsh-bb-input",
        style: { flex: "1 1 200px", minWidth: "160px" },
        value: query,
        placeholder: tt("passwords.search", "Search accounts"),
        "aria-label": tt("passwords.search", "Search accounts"),
        onInput: event => setQuery(event.currentTarget.value),
      }),
      h("div", { key: "filters", style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" } }, [
        pill("all", tt("passwords.filter.all", "All")),
        pill("totp", tt("passwords.filter.totp", "2FA Codes")),
        pill("security", tt("passwords.filter.security", "Security")),
        pill("deleted", tt("passwords.filter.deleted", "Deleted")),
      ]),
      h("button", {
        key: "add-trigger",
        type: "button",
        className: "dsh-bb-primary",
        style: { marginLeft: "auto" },
        disabled: busy,
        onClick: () => {
          if (formOpen && editing === null) setFormOpen(false)
          else { setEditing(null); setFormOpen(true) }
        },
      }, "+ " + t("passwords.add")),
    ]),
    ...visible.map(item => {
      const flags = auditFlags.get(item.id)
      const warnings = flags === undefined ? [] : [
        flags.weak ? tt("passwords.audit.weak", "weak") : "",
        flags.reused ? tt("passwords.audit.reused", "reused") : "",
        flags.insecureHttp ? tt("passwords.audit.insecureHttp", "HTTP") : "",
      ].filter(Boolean)
      return h("div", { key: item.id, className: "dsh-bb-row dsh-bb-vault-card", style: styles.row }, [
        h("span", { key: "text", style: { ...styles.label, flex: "1 1 180px", minWidth: 0, overflowWrap: "anywhere", cursor: "default" } }, [
          h("span", { key: "label", style: { fontWeight: 600, fontSize: "14px" } }, item.username),
          h("span", { key: "hint", style: styles.hint }, item.origin + (item.deletedAt ? ` · ${tt("passwords.deleted", "deleted")} ${item.deletedAt.slice(0, 10)}` : item.lastUsedAt ? " · " + item.lastUsedAt.slice(0, 10) : "")),
          warnings.length > 0 ? h("span", { key: "warnings", role: "status", style: styles.error }, warnings.join(" · ")) : null,
          filter === "totp" && item.hasTotp === true ? h(TotpCode, { key: "totp", item }) : null,
        ]),
        h("span", { key: "actions", style: { display: "flex", gap: "6px", flexWrap: "wrap" } }, item.deletedAt !== undefined ? [
          h("button", { key: "restore", type: "button", style: styles.button, disabled: busy, onClick: () => credentialAction(item, "restore") }, tt("passwords.restore", "Restore")),
          h("button", { key: "purge", type: "button", className: "dsh-bb-danger", style: { ...styles.button, ...styles.dangerButton }, disabled: busy, onClick: () => credentialAction(item, "purge", "passwords.confirmPurge") }, tt("passwords.purge", "Purge")),
        ] : [
          h("button", { key: "edit", type: "button", style: styles.button, disabled: busy, onClick: () => { setEditing(item); setFormOpen(true) } }, t("passwords.edit")),
          h("button", { key: "delete", type: "button", className: "dsh-bb-danger", style: { ...styles.button, ...styles.dangerButton }, disabled: busy, onClick: () => credentialAction(item, "remove", "passwords.confirmDelete") }, t("passwords.delete")),
        ]),
      ])
    }),
    visible.length === 0 && items !== null ? h("p", { key: "empty", style: styles.hint }, tt("passwords.empty", "No matching accounts.")) : null,
    formOpen ? h("div", { key: "editor", className: "dsh-bb-vault-card", style: { marginTop: "10px", padding: "12px 14px" } }, [
      h("div", { key: "head", style: { fontWeight: 600, fontSize: "13px", marginBottom: "10px" } }, editing === null ? t("passwords.add") : t("passwords.edit")),
      h("form", { key: editing?.id ?? "new", onSubmit: submit }, [
        h("fieldset", { key: "fields", disabled: busy, style: { border: 0, margin: 0, padding: 0, display: "grid", gap: "10px" } }, [
          editing === null ? field("origin", h("input", { key: "control", name: "origin", className: "dsh-bb-input", required: true, placeholder: "https://example.com" })) : null,
          field("username", h("input", { key: "control", name: "username", className: "dsh-bb-input", required: true, defaultValue: editing?.username ?? "", autoComplete: "off" })),
          field("password", h("span", { key: "control", className: "dsh-bb-password-controls" }, [
            h("span", { key: "entry", className: "dsh-bb-password-entry" }, [
              h("input", { key: "input", name: "password", type: passwordVisible ? "text" : "password", className: "dsh-bb-input", required: editing === null, autoComplete: "new-password" }),
              h("button", { key: "visibility", type: "button", className: "dsh-bb-password-eye", "aria-label": passwordVisible ? tt("passwords.hide", "Hide password") : tt("passwords.show", "Show password"), "aria-pressed": passwordVisible, onClick: () => setPasswordVisible(value => !value) },
                h("svg", { width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, [
                  h("path", { key: "outline", d: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" }),
                  h("circle", { key: "pupil", cx: 12, cy: 12, r: 3 }),
                  passwordVisible ? h("path", { key: "slash", d: "m3 3 18 18" }) : null,
                ])),
            ]),
            h("button", { key: "generate", type: "button", style: styles.button, onClick: generatePassword }, tt("passwords.generate", "Generate")),
          ])),
          field("totpSecret", h("input", { key: "control", name: "totpSecret", className: "dsh-bb-input", autoComplete: "off", placeholder: "Base32 or otpauth://totp/…" })),
          field("note", h("input", { key: "control", name: "note", className: "dsh-bb-input", defaultValue: editing?.note ?? "", autoComplete: "off" })),
          h("div", { key: "actions", style: { display: "flex", gap: "8px", justifyContent: "flex-end" } }, [
            h("button", { key: "cancel", type: "button", style: styles.button, disabled: busy, onClick: () => { setEditing(null); setFormOpen(false) } }, t("passwords.cancel")),
            h("button", { key: "save", type: "submit", className: "dsh-bb-primary", disabled: busy }, editing === null ? t("passwords.add") : t("passwords.save")),
          ]),
        ]),
      ]),
    ]) : null,
  ])
}

/** The settings page section. */
/**
 * The references section: what was selected in a page earlier, and the way back.
 *
 * It lists and reveals only. A capture starts from the page — the assistant's
 * tool, or a browser menu once one exists — because a selection lives in the
 * page, not in this panel. A host without the reference routes makes the list
 * request fail, and the section then renders nothing, exactly like a settings
 * row an older host does not serve.
 */
function References(props) {
  useLocaleVersion()
  const t = translateNow
  const [rows, setRows] = useState([])
  const [status, setStatus] = useState("loading")
  const [pending, setPending] = useState("")
  const [outcome, setOutcome] = useState(null)
  const [exporting, setExporting] = useState("")
  const [importing, setImporting] = useState(false)
  const [importNote, setImportNote] = useState("")
  const fileInput = useRef(null)
  const alive = useRef(true)
  const loadRevision = useRef(0)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; loadRevision.current += 1 }
  }, [])

  const load = useCallback(() => {
    const revision = ++loadRevision.current
    setStatus("loading")
    fetch(`${REFERENCE_LIST_ROUTE}?limit=10`, { headers: { accept: "application/json" } })
      .then(response => response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`)))
      .then(data => {
        if (!alive.current || loadRevision.current !== revision) return
        setRows(Array.isArray(data.references) ? data.references : [])
        setStatus("ready")
      })
      .catch(() => { if (alive.current && loadRevision.current === revision) setStatus("failed") })
  }, [])
  useEffect(() => { load() }, [load])

  const label = state => {
    if (state === "revealed") return t("refs.revealed")
    if (state === "ambiguous") return t("refs.ambiguous")
    if (state === "missing") return t("refs.missing")
    if (state === "page-mismatch") return t("refs.pageMismatch")
    if (state === "session-unavailable") return t("refs.sessionUnavailable")
    if (state === "not-found") return t("refs.notFound")
    if (state === "added") return t("refs.added")
    if (state === "addFailed") return t("refs.addFailed")
    if (state === "removed") return t("refs.removed")
    if (state === "removeFailed") return t("refs.removeFailed")
    return t("refs.failed")
  }
  const reveal = referenceId => {
    setPending(referenceId)
    setOutcome(null)
    fetch(REFERENCE_REVEAL_ROUTE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ referenceId }),
    }).then(async response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    })
      .then(data => { if (alive.current) setOutcome({ referenceId, status: data.status || "unavailable" }) })
      .catch(() => { if (alive.current) setOutcome({ referenceId, status: "failed" }) })
      .finally(() => { if (alive.current) setPending("") })
  }
  const exportAs = format => {
    setExporting(format)
    setOutcome(null)
    fetch(`${REFERENCE_EXPORT_ROUTE}?format=${encodeURIComponent(format)}`, { headers: { accept: "*/*" } })
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const blob = await response.blob()
        if (!alive.current) return
        const disposition = response.headers.get("content-disposition") || ""
        const named = /filename="([^"]+)"/.exec(disposition)
        const fallback = { jsonl: "browser-references.jsonl", markdown: "browser-references.md", zip: "browser-references.zip" }[format] || "browser-references.zip"
        const url = URL.createObjectURL(blob)
        const link = document.createElement("a")
        link.href = url
        link.download = named ? named[1] : fallback
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 0)
      })
      .catch(() => { if (alive.current) setOutcome({ referenceId: "", status: "failed" }) })
      .finally(() => { if (alive.current) setExporting("") })
  }
  /**
   * Restore a `format=zip` export. The route re-verifies every hash and reports per-record
   * rejections; a partial import is shown as such rather than as a clean success.
   * @param file - the user-picked archive.
   */
  const importFrom = file => {
    if (!file) return
    setImporting(true)
    setImportNote("")
    setOutcome(null)
    fetch(REFERENCE_IMPORT_ROUTE, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: file,
    })
      .then(async response => {
        const data = await response.json().catch(() => ({}))
        if (!response.ok || data.ok !== true) throw new Error(String(data.error || `HTTP ${response.status}`))
        return data
      })
      .then(data => {
        if (!alive.current) return
        const rejected = Array.isArray(data.rejected) ? data.rejected.length : 0
        setImportNote(`${t("refs.importDone")} ${String(data.added)}/${String(data.references)}`
          + (rejected > 0 ? ` · ${String(rejected)} ${t("refs.importPartial")}` : ""))
        load()
      })
      .catch(() => { if (alive.current) setImportNote(t("refs.importFailed")) })
      .finally(() => {
        if (!alive.current) return
        setImporting(false)
        if (fileInput.current) fileInput.current.value = ""
      })
  }

  /**
   * "Add to conversation" feeds the durable delivery queue; the DSH client
   * drains that queue into the real draft. The record itself is untouched, so
   * a failed add can be retried without re-capturing the page.
   */
  const postDelivery = (path, body, okStatus, failStatus, referenceId) => {
    setPending(referenceId)
    setOutcome(null)
    fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
      .then(async response => ({ ok: response.ok, data: await response.json().catch(() => ({})) }))
      .then(({ ok, data }) => {
        if (alive.current) setOutcome({ referenceId, status: ok && data.ok !== false ? okStatus : failStatus })
      })
      .catch(() => { if (alive.current) setOutcome({ referenceId, status: failStatus }) })
      .finally(() => { if (alive.current) setPending("") })
  }
  const addToDraft = referenceId => postDelivery(
    REFERENCE_INSERT_ROUTE, { referenceId }, "added", "addFailed", referenceId,
  )
  const removeFromDraft = referenceId => postDelivery(
    REFERENCE_DELIVERY_REMOVE_ROUTE, { referenceId }, "removed", "removeFailed", referenceId,
  )
  const withActions = props && props.withActions === true

  const transferring = exporting !== "" || importing
  const sourceLabel = url => {
    try { return new URL(url).host } catch { return "" }
  }
  const preview = item => (Array.isArray(item.parts) ? item.parts : []).map(part =>
    part.type === "image" ? `${t("refs.image")}${part.preview ? ` · ${part.preview}` : ""}`
      : part.type === "table" ? `${t("refs.table")}${part.preview ? ` · ${part.preview}` : ""}`
        : String(part.preview || "")).filter(Boolean).join(" · ")

  return h("details", { style: styles.group, className: "dsh-bb-references" }, [
    h("summary", { key: "head", style: { ...styles.groupTitle, fontWeight: 500 } }, [
      t("refs.title"),
      rows.length > 0 ? h("span", { key: "count", className: "dsh-bb-ref-count" }, `${rows.length} ${t("refs.records")}`) : null,
    ]),
    h("div", { key: "toolbar", className: "dsh-bb-ref-toolbar" }, [
      h("button", { key: "refresh", type: "button", style: styles.button, disabled: status === "loading", onClick: load }, t("refs.refresh")),
    ]),
    status === "failed" ? h("p", { key: "error", role: "alert", style: styles.error }, t("refs.loadFailed")) : null,
    status === "loading" && rows.length === 0 ? h("p", { key: "loading", role: "status", style: styles.hint }, t("refs.reading")) : null,
    status === "ready" && rows.length === 0 ? h("p", { key: "empty", style: styles.hint }, t("refs.empty")) : null,
    h("ul", { key: "list", className: "dsh-bb-ref-list", "aria-busy": status === "loading" }, rows.map(item => h("li", {
      key: item.referenceId, className: "dsh-bb-ref-item",
    }, [
      h("div", { key: "text", className: "dsh-bb-ref-content" }, [
        h("span", { key: "title", className: "dsh-bb-ref-title", title: item.title || item.pageUrl }, item.title || sourceLabel(item.pageUrl) || t("refs.untitled")),
        preview(item) ? h("p", { key: "preview", className: "dsh-bb-ref-preview" }, preview(item)) : null,
        h("div", { key: "meta", className: "dsh-bb-ref-meta" }, [
          h("span", { key: "source", className: "dsh-bb-ref-source", title: item.pageUrl }, sourceLabel(item.pageUrl)),
          h("time", { key: "date", dateTime: item.capturedAt }, new Date(item.capturedAt).toLocaleDateString(getCurrentLocale())),
          h("span", { key: "parts" }, `${item.partCount} ${t("refs.parts")}`),
        ]),
        outcome !== null && outcome.referenceId === item.referenceId
          ? h("p", { key: "outcome", role: "status", className: "dsh-bb-ref-outcome", style: outcome.status === "revealed" || outcome.status === "added" || outcome.status === "removed" ? styles.hint : styles.error }, label(outcome.status))
          : null,
      ]),
      h("div", { key: "actions", className: "dsh-bb-ref-actions" }, [
        withActions ? h("button", {
          key: "add", type: "button", style: styles.button,
          disabled: pending !== "", onClick: () => addToDraft(item.referenceId),
        }, t("refs.addToDraft")) : null,
        withActions ? h("button", {
          key: "remove", type: "button", style: styles.button,
          disabled: pending !== "", onClick: () => removeFromDraft(item.referenceId),
        }, t("refs.remove")) : null,
        h("button", {
          key: "reveal", type: "button", style: styles.button,
          disabled: pending !== "", onClick: () => reveal(item.referenceId),
          "aria-label": `${t("refs.reveal")} · ${item.title || sourceLabel(item.pageUrl)}`,
        }, pending === item.referenceId ? t("refs.loading") : t("refs.reveal")),
      ]),
    ]))),
    h("details", { key: "transfer", className: "dsh-bb-ref-transfer" }, [
      h("summary", { key: "label", style: styles.hint }, t("refs.transfer")),
      h("div", { key: "exports", className: "dsh-bb-ref-transfer-actions" }, [
        ...["jsonl", "markdown", "zip"].map(format => h("button", {
          key: format,
          type: "button",
          style: styles.button,
          disabled: transferring,
          onClick: () => exportAs(format),
        }, `${t("refs.export")} ${t(format === "jsonl" ? "refs.exportJsonl" : format === "markdown" ? "refs.exportMarkdown" : "refs.exportZip")}`)),
      ]),
      h("div", { key: "imports", className: "dsh-bb-ref-transfer-actions" }, [
        h("input", {
          key: "file",
          type: "file",
          accept: ".zip,application/zip",
          ref: fileInput,
          style: { display: "none" },
          onChange: event => importFrom(event.target.files && event.target.files[0]),
        }),
        h("button", {
          key: "importButton",
          type: "button",
          style: styles.button,
          disabled: transferring,
          onClick: () => { if (fileInput.current) fileInput.current.click() },
        }, importing ? t("refs.importBusy") : t("refs.import")),
      ]),
    ]),
    importNote !== "" ? h("p", { key: "importNote", role: "status", style: styles.hint }, importNote) : null,
    outcome !== null && outcome.referenceId === "" ? h("p", { key: "transfer-error", role: "alert", style: styles.error }, t("refs.failed")) : null,
  ])
}

/**
 * The record list is kept for the test seam only. The user-facing entry was
 * removed: the conversation input now renders one card per reference, so a
 * separate aggregate history menu duplicated the same content.
 */


  return { DeliverySettings, CookieDiagnostics, CredentialsSettings, References }
}
