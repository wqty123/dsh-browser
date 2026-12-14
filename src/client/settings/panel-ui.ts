import { createPanelControls } from './panel-controls-ui.ts'
import { createPanelSections } from './panel-sections-ui.ts'
import { createPanelRoot } from './panel-root-ui.ts'

export function createSettingsUi(deps) {
const styles = {
  wrap: { display: "flex", flexDirection: "column", gap: "14px" },
  lead: { opacity: 0.75, lineHeight: 1.6, margin: 0 },
  group: { minWidth: 0 },
  groupTitle: { margin: "0 0 2px", fontSize: "13.5px", fontWeight: 600, color: "var(--dsw-alias-label-primary, inherit)" },
  row: { display: "flex", gap: "12px", alignItems: "center" },
  label: { display: "flex", flexDirection: "column", minWidth: 0, gap: "2px", cursor: "pointer" },
  hint: { color: "var(--dsw-alias-label-tertiary, light-dark(#6b7280, #9ca3af))", fontSize: "12px", lineHeight: 1.45 },
  status: { opacity: 0.7, minHeight: "18px" },
  error: { color: "var(--dsw-alias-label-error, light-dark(#b91c1c, #f87171))" },
  pathLine: { opacity: 0.78, wordBreak: "break-all", lineHeight: 1.5 },
  button: {
    minHeight: "32px",
    padding: "5px 12px",
    borderRadius: "8px",
    border: "1px solid var(--dsw-alias-border, light-dark(#d4d4d8, #3f3f46))",
    background: "var(--dsw-alias-bg-layer-1, light-dark(#ffffff, #23252a))",
    color: "var(--dsw-alias-label-primary, inherit)",
    font: "inherit",
    fontSize: "12.5px",
    fontWeight: 500,
    cursor: "pointer",
  },
  primaryButton: {
    minHeight: "32px",
    padding: "5px 14px",
    borderRadius: "8px",
    border: "1px solid transparent",
    background: "var(--dsw-alias-brand-primary, light-dark(#2563eb, #3b82f6))",
    color: "var(--dsw-alias-label-primary-foreground, #ffffff)",
    font: "inherit",
    fontSize: "12.5px",
    fontWeight: 600,
    cursor: "pointer",
  },
  dangerButton: {
    color: "var(--dsw-alias-state-error-primary, light-dark(#b42318, #f87171))",
    borderColor: "color-mix(in srgb, currentColor 38%, transparent)",
    background: "color-mix(in srgb, currentColor 6%, transparent)",
  },
  filterPill: { minHeight: "28px", padding: "3px 11px", borderRadius: "999px", fontSize: "12px" },
  filterSelected: {
    color: "var(--dsw-alias-brand-primary, light-dark(#1d4ed8, #93c5fd))",
    background: "color-mix(in srgb, currentColor 14%, transparent)",
    borderColor: "color-mix(in srgb, currentColor 45%, transparent)",
    fontWeight: 600,
  },
  badge: { display: "inline-block", padding: "1px 8px", marginRight: "8px", borderRadius: "999px", fontSize: "11px", fontWeight: 500, lineHeight: 1.6, border: "1px solid transparent" },
  badgeOk: { color: "light-dark(#15803d, #34d399)", borderColor: "color-mix(in srgb, currentColor 40%, transparent)", background: "color-mix(in srgb, currentColor 12%, transparent)" },
  badgeWarn: { color: "light-dark(#92400e, #fbbf24)", borderColor: "color-mix(in srgb, currentColor 45%, transparent)", background: "color-mix(in srgb, currentColor 12%, transparent)" },
  badgeError: { color: "light-dark(#b91c1c, #f87171)", borderColor: "color-mix(in srgb, currentColor 45%, transparent)", background: "color-mix(in srgb, currentColor 12%, transparent)" },
  badgeUnknown: { color: "light-dark(#52525b, #a1a1aa)", borderColor: "color-mix(in srgb, currentColor 40%, transparent)", background: "color-mix(in srgb, currentColor 12%, transparent)" },
  kv: { display: "grid", gridTemplateColumns: "auto 1fr", gap: "4px 12px", margin: "8px 0 0", fontSize: "12px" },
  kvKey: { color: "var(--dsw-alias-label-tertiary, light-dark(#6b7280, #9ca3af))" },
  kvVal: { lineHeight: 1.5 },
  mono: { fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", fontSize: "11.5px", whiteSpace: "pre-wrap", wordBreak: "break-all", background: "var(--dsw-alias-bg-layer-2, light-dark(#f4f4f5, #1f2126))", border: "1px solid var(--dsw-alias-border-l2, light-dark(#e4e4e7, #2c2f36))", borderRadius: "7px", padding: "8px 10px", marginTop: "6px" },
  buttons: { display: "flex", gap: "8px", alignItems: "center", marginTop: "10px", flexWrap: "wrap" },
}

  const controls = createPanelControls({ ...deps, styles })
  const sections = createPanelSections({ ...deps, styles, controls })
  const root = createPanelRoot({ ...deps, styles, controls, sections })
  return {
    CompatibilityReport: root.CompatibilityReport,
    HostPatchControls: controls.HostPatchControls,
    Readiness: controls.Readiness,
    References: sections.References,
    SettingsRoot: root.SettingsRoot,
  }
}
