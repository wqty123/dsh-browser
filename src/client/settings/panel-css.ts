export const SETTINGS_PANEL_CSS = `
.dsh-bb-settings .dsh-bb-row {
  min-height: 36px;
  align-items: center;
  justify-content: space-between;
  padding: 8px 0;
  border-bottom: .5px solid var(--dsw-alias-border-l2, GrayText);
  border-radius: 0;
  background: transparent;
}
.dsh-bb-settings { font-size: 14px; line-height: 22px; }
.dsh-bb-settings .dsh-bb-vault-card { padding: 10px 12px; margin: 8px 0; gap: 12px; flex-wrap: wrap; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3)); border-radius: 10px; background: var(--dsw-alias-bg-layer-2, light-dark(#f7f8fa, #202226)); }
.dsh-bb-settings .dsh-bb-danger:hover:not(:disabled) { background: color-mix(in srgb, currentColor 10%, transparent) !important; }
.dsh-bb-password-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dsh-bb-password-entry { display: flex; position: relative; flex: 1 1 160px; min-width: 0; }
.dsh-bb-settings .dsh-bb-password-entry input { padding-right: 36px; }
.dsh-bb-password-eye { position: absolute; right: 3px; top: 3px; bottom: 3px; width: 30px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 5px; color: var(--dsw-alias-label-secondary, inherit); background: transparent; cursor: pointer; }
.dsh-bb-password-eye:hover { background: var(--dsw-alias-fill-hover, rgba(128,128,128,.12)); }
.dsh-bb-delivery-failure { display: block; min-width: 0; }
.dsh-bb-delivery-failure .dsh-bb-dd { width: 100%; max-width: 100%; }
.dsh-bb-delivery-failure .dsh-bb-dd-btn { width: 100%; justify-content: space-between; }
.dsh-bb-references > summary { display: list-item; }
.dsh-bb-ref-count { margin-left: 8px; color: var(--dsw-alias-label-tertiary, GrayText); font-size: 12px; font-weight: 400; }
.dsh-bb-ref-toolbar, .dsh-bb-ref-transfer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.dsh-bb-ref-toolbar { justify-content: flex-end; margin: 4px 0; }
.dsh-bb-ref-list { list-style: none; padding: 0; margin: 0; }
.dsh-bb-ref-item { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: .5px solid var(--dsw-alias-border-l2, GrayText); }
.dsh-bb-ref-content { flex: 1; min-width: 0; display: grid; gap: 4px; }
.dsh-bb-ref-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dsh-bb-ref-preview { margin: 0; color: var(--dsw-alias-label-secondary, inherit); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; font-size: 13px; line-height: 1.5; }
.dsh-bb-ref-meta { display: flex; flex-wrap: wrap; gap: 4px 8px; color: var(--dsw-alias-label-tertiary, GrayText); font-size: 12px; line-height: 1.5; }
.dsh-bb-ref-source { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-bb-ref-item > button { flex: none; white-space: nowrap; }
.dsh-bb-ref-transfer { margin-top: 10px; }
.dsh-bb-ref-transfer-actions { padding: 6px 0; }
.dsh-bb-ref-outcome { margin: 0; font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
@media (pointer: coarse) { .dsh-bb-ref-item > button, .dsh-bb-ref-toolbar button, .dsh-bb-ref-transfer-actions button { min-height: 40px !important; } }
.dsh-bb-ref-menu { position: relative; display: inline-flex; align-items: center; }
.dsh-bb-ref-toggle { font: inherit; padding: 4px 10px; border: .5px solid var(--dsw-alias-border-l2, GrayText); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; white-space: nowrap; }
.dsh-bb-ref-toggle:hover { background: var(--dsw-alias-fill-hover, rgba(127,127,127,.12)); }
.dsh-bb-ref-popover { position: fixed; right: 24px; bottom: 88px; z-index: 2147483000; width: min(460px, calc(100vw - 32px)); max-height: min(70vh, 640px); overflow: auto; padding: 14px 16px; border: .5px solid var(--dsw-alias-border-l2, GrayText); border-radius: 10px; background: var(--dsw-alias-bg-l1, Canvas); color: var(--dsw-alias-label-primary, CanvasText); box-shadow: 0 8px 28px rgba(0,0,0,.18); font-size: 13px; }
.dsh-bb-ref-actions { display: flex; flex-wrap: wrap; gap: 6px; flex: none; }
.dsh-bb-ref-actions button { font-size: 12px; }
@media (pointer: coarse) { .dsh-bb-ref-actions button, .dsh-bb-ref-toggle { min-height: 40px !important; } }
.dsh-bb-settings .dsh-bb-diagnostics { margin-top: 4px; }
.dsh-bb-diagnostics code { display: block; max-height: 160px; overflow: auto; }
.dsh-bb-toggle { justify-content: space-between; cursor: pointer; }
.dsh-bb-toggle:has(:disabled) { cursor: default; }
.dsh-bb-switch {
  appearance: none;
  position: relative;
  flex: 0 0 36px;
  width: 36px;
  height: 20px;
  margin: 0;
  box-sizing: border-box;
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-border-l3, GrayText);
  color: var(--dsw-alias-switch-thumb, Canvas);
  cursor: inherit;
}
.dsh-bb-switch::after {
  content: "";
  position: absolute;
  inset: 2px auto auto 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  corner-shape: round;
  background: currentColor;
}
.dsh-bb-switch:checked {
  background: var(--dsw-alias-brand-primary, Highlight);
  color: var(--dsw-alias-label-primary-foreground, HighlightText);
}
.dsh-bb-switch:checked::after { transform: translateX(16px); }
.dsh-bb-switch:disabled { opacity: .6; }
.dsh-bb-settings :is(button, input, textarea, select, summary):focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, Highlight);
  outline-offset: 2px;
}
.dsh-bb-settings summary { cursor: pointer; padding: 5px 0; }
.dsh-bb-settings .dsh-bb-dd { flex: 0 1 auto; margin: 0; }
.dsh-bb-settings .dsh-bb-dd-btn {
  min-height: 36px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-module-platform, ButtonFace);
}
.dsh-bb-settings .dsh-bb-dd-list { left: auto; right: 0; }
.dsh-bb-settings .dsh-bb-input {
  box-sizing: border-box;
  width: 100%;
  min-height: 34px;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border, GrayText);
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  font: inherit;
}
.dsh-bb-settings fieldset { min-inline-size: 0; }
.dsh-bb-settings textarea { resize: vertical; }
.dsh-bb-row {
  border-radius: 8px;
  padding: 7px 9px;
  color: var(--dsw-alias-label-primary, inherit);
  transition: background-color .12s ease;
}
/* Only the switch rows act as a single control; status and selector rows are plain text. */
.dsh-bb-toggle:hover:not(:has(:disabled)) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15));
}
.dsh-bb-toggle:active:not(:has(:disabled)) {
  background: var(--dsw-alias-interactive-bg-active, rgba(128,128,128,.22));
}
/* The dropdown is drawn here rather than by the OS.
   A native <select> paints its popup with system colours on Windows: the highlight overrides
   whatever the option sets (white text on a white bar), and the list carries a border no CSS
   can remove. Only the collapsed control is styleable, so a panel that matches its theme
   everywhere else ends up with one control that does not. Everything below is ours: the
   surface, the highlight, and the absence of that line. */
.dsh-bb-dd {
  position: relative;
  display: inline-block;
  max-width: min(100%, calc(100vw - 32px));
  margin-top: 4px;
}
.dsh-bb-dd-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 4px 8px 4px 9px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4));
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.12));
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsh-bb-dd-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.18));
}
.dsh-bb-dd-btn:disabled { opacity: .55; cursor: default; }
.dsh-bb-dd-btn > span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-bb-dd-caret { flex-shrink: 0; opacity: .6; font-size: 10px; line-height: 1; }
.dsh-bb-dd-list {
  position: absolute;
  box-sizing: border-box;
  z-index: 20;
  top: calc(100% + 4px);
  left: 0;
  width: max-content;
  min-width: 100%;
  max-width: min(340px, calc(100vw - 32px));
  padding: 4px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2, light-dark(#ffffff, #26292f));
  color: var(--dsw-alias-label-primary, light-dark(#1f2328, #e8eaed));
  box-shadow: 0 6px 20px rgba(0,0,0,.28);
}
.dsh-bb-dd-opt {
  display: block;
  box-sizing: border-box;
  width: 100%;
  padding: 6px 9px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
/* The same ellipse the rows use, so the panel reads as one surface — and it is ours to draw,
   which is the whole reason this control exists. */
.dsh-bb-dd-opt:hover,
.dsh-bb-dd-opt[data-active="true"] {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.18));
}
.dsh-bb-dd-opt[aria-selected="true"] { font-weight: 600; }

/* Live-view panel. Fixed layer rather than a slot: the host has no stable slot for an extra
   surface over the conversation, and a layer works in every layout including a phone. */
.dsh-bw-watch {
  position: fixed; right: 16px; bottom: 16px; font-family: inherit;
  /* Below a modal or popover rather than above everything: the old 2147483000 sat on top of the page,
   * its inputs and any dialog the host opened (issue #46). A floating helper is a guest here. */
  z-index: 1000;
}
.dsh-bw-watch-open {
  display: inline-flex; align-items: center; gap: 7px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border, rgba(128,128,128,.45)); border-radius: 999px;
  padding: 7px 13px; font-size: 12px; color: inherit;
  background: var(--dsw-alias-interactive-bg, rgba(128,128,128,.12));
}
.dsh-bw-watch-open:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.2)); }
.dsh-bw-watch-dot { width: 7px; height: 7px; border-radius: 50%; background: #d9534f; }
.dsh-bw-watch-panel {
  position: absolute; right: 0; bottom: calc(100% + 8px); width: min(560px, calc(100vw - 32px));
  /* The panel used to sit at 40px from the bottom while the button it hangs off occupied 16-46px
   * from the bottom edge of its own box: the two overlapped by 6px and, because the panel's
   * background is opaque, it covered the only way back out (issue #46). 100% is the button's own
   * height, so the gap survives a font-size or padding change instead of being a second magic
   * number. */
  border: 1px solid var(--dsw-alias-border, rgba(128,128,128,.35)); border-radius: 10px;
  /* --dsw-alias-bg-elevated does not exist in the theme this ships against (measured on rc.5: 0
   * occurrences, while --dsw-alias-bg-layer-2 has 5). With a token that is never defined, the
   * fallback is what everyone sees — a dark card in a light theme. bg-layer-2 is the token the
   * host's own elevated rows use. */
  background: var(--dsw-alias-bg-layer-2, #1b1b1f); color: inherit; overflow: hidden;
  box-shadow: 0 10px 30px rgba(0,0,0,.35);
}
.dsh-bw-watch-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; font-size: 12px; }
.dsh-bw-watch-title { font-weight: 600; }
.dsh-bw-watch-state { opacity: .7; margin-left: auto; }
.dsh-bw-watch-session {
  max-width: 40%; font-size: 11px; color: inherit; background: transparent; cursor: pointer;
  border: 1px solid var(--dsw-alias-border, rgba(128,128,128,.45)); border-radius: 5px; padding: 2px 4px;
}
.dsh-bw-watch-session[hidden] { display: none; }
.dsh-bw-watch-close {
  /* A visible control, not a hinted one: the old close was a 16px glyph at 70% opacity with no border
   * or background, in the same colour as the title — reported as 'no way out but a page refresh'
   * (issue #46). */
  border: 1px solid var(--dsw-alias-border, rgba(128,128,128,.45)); border-radius: 6px;
  background: var(--dsw-alias-interactive-bg, rgba(128,128,128,.12));
  color: inherit; cursor: pointer; font-size: 14px; line-height: 1; padding: 3px 7px;
}
.dsh-bw-watch-close:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.2)); }
.dsh-bw-watch-stage { background: #000; min-height: 120px; display: flex; align-items: center; justify-content: center; }
.dsh-bw-watch-img { display: block; max-width: 100%; height: auto; }
/* The hidden ATTRIBUTE is styled by the UA sheet as [hidden]{display:none}, and an author rule
 * defeats it whatever its specificity — so img.hidden = true in the script did nothing and the
 * empty-state image kept taking space (issue #46). */
.dsh-bw-watch-img[hidden] { display: none; }
.dsh-bw-watch-note { margin: 0; padding: 24px 14px; font-size: 12px; opacity: .75; text-align: center; }
.dsh-bw-watch-foot {
  display: flex; align-items: center; gap: 8px; padding: 7px 10px;
  font-size: 11px; border-top: 1px solid var(--dsw-alias-border, rgba(128,128,128,.25));
}
.dsh-bw-watch-readonly { opacity: .6; }
.dsh-bw-watch-bridge { padding: 8px 10px; font-size: 11px; border-bottom: 1px solid var(--dsw-alias-border, rgba(128,128,128,.25)); background: rgba(217,83,79,.12); }
.dsh-bw-watch-bridge-line { line-height: 1.5; }
.dsh-bw-watch-bridge-cmd { display: block; margin-top: 5px; padding: 5px 7px; font-size: 11px; white-space: pre-wrap; word-break: break-all; background: rgba(0,0,0,.28); border-radius: 5px; }
.dsh-bw-watch-stop {
  margin-left: auto; cursor: pointer; font-size: 11px; padding: 4px 10px;
  border: 1px solid var(--dsw-alias-border, rgba(128,128,128,.45)); border-radius: 6px;
  background: transparent; color: inherit;
}
`
