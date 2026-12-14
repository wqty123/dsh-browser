import { createPanelControls } from './panel-controls-ui.ts'
import { createPanelSections } from './panel-sections-ui.ts'
import { createPanelRoot } from './panel-root-ui.ts'

export function createSettingsUi(deps) {
const styles = {
  wrap: { display: "flex", flexDirection: "column", gap: "12px" },
  lead: { opacity: 0.75, lineHeight: 1.6, margin: 0 },
  group: { minWidth: 0 },
  groupTitle: { margin: "0 0 2px", fontSize: "14px", fontWeight: 600, color: "var(--dsw-alias-label-primary, inherit)" },
  row: { display: "flex", gap: "10px", alignItems: "flex-start" },
  label: { display: "flex", flexDirection: "column", minWidth: 0, gap: "2px", cursor: "pointer" },
  hint: { color: "var(--dsw-alias-label-tertiary, inherit)", fontSize: "12px", lineHeight: 1.5 },
  status: { opacity: 0.7, minHeight: "18px" },
  error: { color: "var(--dsw-alias-label-error, #c9342c)" },
  pathLine: { opacity: 0.6, wordBreak: "break-all", lineHeight: 1.5 },
  button: { minHeight: "32px", padding: "5px 12px", borderRadius: "8px", border: "1px solid var(--dsw-alias-border, rgba(128,128,128,.4))", background: "transparent", color: "inherit", font: "inherit", cursor: "pointer" },
  dangerButton: { color: "var(--dsw-alias-state-error-primary, light-dark(#b42318, #ff8a80))", borderColor: "color-mix(in srgb, currentColor 45%, transparent)" },
  filterPill: { minHeight: "30px", padding: "3px 12px", borderRadius: "999px", fontSize: "12px" },
  filterSelected: { color: "var(--dsw-alias-brand-primary, light-dark(#1d4ed8, #8ab4ff))", background: "color-mix(in srgb, currentColor 12%, transparent)", borderColor: "currentColor", fontWeight: 600 },
  // Readiness: one headline state, three one-line facts, and at most two buttons. The colours are
  // the only place this panel states an opinion, which is why they carry no text of their own —
  // the label next to them is always a locale string.
  badge: { display: "inline-block", padding: "1px 8px", marginRight: "8px", borderRadius: "10px", fontSize: "11px", lineHeight: 1.6, border: "1px solid transparent" },
  badgeOk: { color: "#2f9e44", borderColor: "rgba(47,158,68,.5)", background: "rgba(47,158,68,.12)" },
  // Amber is "recoverable, act if you want"; red is reserved for a real failure. A blocked
  // readiness whose extension is simply not connected used to be red, which read as "your
  // browser was found but it is broken".
  badgeWarn: { color: "light-dark(#805200, #fbbf24)", borderColor: "color-mix(in srgb, currentColor 45%, transparent)", background: "color-mix(in srgb, currentColor 10%, transparent)" },
  badgeError: { color: "#e5534b", borderColor: "rgba(229,83,75,.5)", background: "rgba(229,83,75,.12)" },
  badgeUnknown: { color: "#a0a0a8", borderColor: "rgba(160,160,168,.5)", background: "rgba(160,160,168,.12)" },
  kv: { display: "grid", gridTemplateColumns: "auto 1fr", gap: "3px 12px", margin: "8px 0 0", fontSize: "12px" },
  kvKey: { opacity: 0.68 },
  kvVal: { lineHeight: 1.5 },
  mono: { fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", fontSize: "11px", whiteSpace: "pre-wrap", wordBreak: "break-all", background: "var(--dsw-alias-bg-layer-2, rgba(0,0,0,.22))", borderRadius: "5px", padding: "4px 6px", marginTop: "4px" },
  buttons: { display: "flex", gap: "8px", alignItems: "center", marginTop: "10px", flexWrap: "wrap" },
}

/**
 * A dropdown drawn by this panel rather than by the operating system.
 *
 * Replaces a native `<select>`, whose popup Windows paints with system colours: the hover
 * highlight overrode the option's background (white text on a white bar) and the list carried
 * a border no CSS could remove. Both are unfixable from outside the control, and this panel's
 * two dropdowns were the only places it did not match its own theme.
 *
 * Keyboard and assistive-technology behaviour is reimplemented rather than inherited, which is
 * the cost of owning the rendering: Up/Down move, Enter/Space commit, Escape closes and
 * returns focus, Home/End jump, clicking outside closes.
 */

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
