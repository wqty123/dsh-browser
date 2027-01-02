export const SETTINGS_PANEL_CSS = `
.dsh-bb-settings {
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary, light-dark(#18181b, #f4f4f5));
  padding-bottom: 52px;
}
.dsh-bb-settings * { box-sizing: border-box; }
.dsh-bb-settings .dsh-bb-row {
  min-height: 40px;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, light-dark(#f0f0f2, #26272c));
  border-radius: 0;
  background: transparent;
}
.dsh-bb-settings .dsh-bb-card-body > .dsh-bb-row:last-child,
.dsh-bb-settings .dsh-bb-card-body > :last-child > .dsh-bb-row:last-child {
  border-bottom: 0;
}
.dsh-bb-settings .dsh-bb-row-stack {
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}
.dsh-bb-settings .dsh-bb-card {
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#e4e4e7, #27272a));
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1, light-dark(#ffffff, #18181b));
  overflow: visible;
}
.dsh-bb-settings .dsh-bb-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 11px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, light-dark(#ececef, #25262b));
  background: var(--dsw-alias-bg-layer-2, light-dark(#fafafa, #1c1d22));
  border-radius: 11px 11px 0 0;
}
.dsh-bb-settings .dsh-bb-card-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-secondary, light-dark(#52525b, #a1a1aa));
  flex: none;
}
.dsh-bb-settings .dsh-bb-card-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--dsw-alias-label-primary, light-dark(#18181b, #f4f4f5));
}
.dsh-bb-settings .dsh-bb-card-body {
  display: flex;
  flex-direction: column;
}
.dsh-bb-settings .dsh-bb-card-pad {
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh-bb-settings .dsh-bb-card-pad:empty { display: none; }
/* Unified top Health & Carrier banner */
.dsh-bb-health {
  border-radius: 11px;
  border: 1px solid light-dark(#a7f3d0, rgba(16, 185, 129, 0.3));
  background: light-dark(#ecfdf5, rgba(16, 185, 129, 0.1));
  overflow: hidden;
  transition: border-color .15s ease, background-color .15s ease;
}
.dsh-bb-health[data-tone="warn"] {
  border-color: light-dark(#fcd34d, rgba(245, 158, 11, 0.36));
  background: light-dark(#fffbeb, rgba(245, 158, 11, 0.11));
}
.dsh-bb-health[data-tone="error"] {
  border-color: light-dark(#fca5a5, rgba(239, 68, 68, 0.38));
  background: light-dark(#fef2f2, rgba(239, 68, 68, 0.12));
}
.dsh-bb-health[data-tone="unknown"] {
  border-color: var(--dsw-alias-border-l2, light-dark(#e4e4e7, #2d2f36));
  background: var(--dsw-alias-bg-layer-2, light-dark(#f4f4f5, #1e1f24));
}
.dsh-bb-health-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  flex-wrap: wrap;
}
.dsh-bb-health-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 200px;
}
.dsh-bb-health-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex: none;
  background: light-dark(#10b981, #34d399);
  box-shadow: 0 0 0 3px light-dark(rgba(16, 185, 129, 0.16), rgba(52, 211, 153, 0.18));
}
.dsh-bb-health[data-tone="warn"] .dsh-bb-health-dot {
  background: light-dark(#d97706, #fbbf24);
  box-shadow: 0 0 0 3px light-dark(rgba(217, 119, 6, 0.16), rgba(251, 191, 36, 0.2));
}
.dsh-bb-health[data-tone="error"] .dsh-bb-health-dot {
  background: light-dark(#dc2626, #f87171);
  box-shadow: 0 0 0 3px light-dark(rgba(220, 38, 38, 0.16), rgba(248, 113, 113, 0.2));
}
.dsh-bb-health[data-tone="unknown"] .dsh-bb-health-dot {
  background: light-dark(#71717a, #a1a1aa);
  box-shadow: none;
}
.dsh-bb-health-text {
  font-size: 12.5px;
  font-weight: 500;
  color: light-dark(#065f46, #6ee7b7);
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh-bb-health[data-tone="warn"] .dsh-bb-health-text { color: light-dark(#92400e, #fcd34d); }
.dsh-bb-health[data-tone="error"] .dsh-bb-health-text { color: light-dark(#991b1b, #fca5a5); }
.dsh-bb-health[data-tone="unknown"] .dsh-bb-health-text { color: var(--dsw-alias-label-secondary, light-dark(#52525b, #a1a1aa)); }
.dsh-bb-health-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  flex: none;
}
.dsh-bb-health-toggle:hover { background: color-mix(in srgb, currentColor 10%, transparent); }
.dsh-bb-health-body {
  padding: 12px 14px;
  border-top: 1px solid color-mix(in srgb, currentColor 16%, transparent);
  background: var(--dsw-alias-bg-layer-1, light-dark(rgba(255,255,255,0.75), rgba(24,24,27,0.78)));
  display: flex;
  flex-direction: column;
  gap: 12px;
}
/* 4-Tab segmented navigation bar */
.dsh-bb-tabs {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
  padding: 4px;
  border-radius: 11px;
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#e4e4e7, #27272a));
  background: var(--dsw-alias-bg-layer-2, light-dark(#f4f4f5, #1c1d22));
}
@media (max-width: 520px) {
  .dsh-bb-tabs { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.dsh-bb-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 0;
  min-height: 34px;
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, light-dark(#52525b, #a1a1aa));
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color .12s ease, color .12s ease, box-shadow .12s ease;
}
.dsh-bb-tab:hover:not([aria-selected="true"]) {
  color: var(--dsw-alias-label-primary, light-dark(#18181b, #f4f4f5));
  background: var(--dsw-alias-interactive-bg-hover, light-dark(rgba(0,0,0,.04), rgba(255,255,255,.05)));
}
.dsh-bb-tab[aria-selected="true"] {
  background: var(--dsw-alias-bg-layer-1, light-dark(#ffffff, #272930));
  border-color: var(--dsw-alias-border-l2, light-dark(#e4e4e7, #363842));
  color: var(--dsw-alias-label-primary, light-dark(#18181b, #ffffff));
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.dsh-bb-tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-bb-settings .dsh-bb-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 6px 12px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: var(--dsw-alias-brand-primary, light-dark(#2563eb, #3b82f6));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: filter 120ms ease, opacity 120ms ease;
}
.dsh-bb-settings .dsh-bb-primary:hover:not(:disabled) {
  filter: brightness(1.08);
}
.dsh-bb-settings .dsh-bb-primary:disabled {
  opacity: 0.55;
  cursor: default;
}
.dsh-bb-settings .dsh-bb-tabpanel[hidden] { display: none !important; }
/* Security Preset segmented control + inline confirmation */
.dsh-bb-preset-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dsh-bb-custom-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: light-dark(#92400e, #fbbf24);
  background: light-dark(#fef3c7, rgba(245, 158, 11, 0.16));
  border: 1px solid light-dark(#fcd34d, rgba(245, 158, 11, 0.35));
}
.dsh-bb-preset-seg {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#e4e4e7, #27272a));
  background: var(--dsw-alias-bg-layer-2, light-dark(#f4f4f5, #1f2026));
}
.dsh-bb-preset-btn {
  min-height: 32px;
  padding: 5px 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, light-dark(#52525b, #a1a1aa));
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: background-color .12s ease, color .12s ease;
}
.dsh-bb-preset-btn:hover:not([aria-pressed="true"]):not(:disabled) {
  color: var(--dsw-alias-label-primary, light-dark(#18181b, #f4f4f5));
  background: var(--dsw-alias-interactive-bg-hover, light-dark(rgba(0,0,0,.05), rgba(255,255,255,.06)));
}
.dsh-bb-preset-btn[aria-pressed="true"] {
  background: var(--dsw-alias-brand-primary, light-dark(#2563eb, #3b82f6));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(37, 99, 235, 0.25);
}
.dsh-bb-inline-confirm {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: 9px;
  border: 1px solid light-dark(#bfdbfe, rgba(59, 130, 246, 0.35));
  background: light-dark(#eff6ff, rgba(59, 130, 246, 0.12));
  font-size: 12.5px;
}
.dsh-bb-inline-confirm-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
/* Configuration path box */
.dsh-bb-path-box {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#e4e4e7, #2d2f36));
  background: var(--dsw-alias-bg-layer-2, light-dark(#f4f4f5, #1f2126));
}
.dsh-bb-path-code {
  flex: 1 1 auto;
  min-width: 0;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, light-dark(#3f3f46, #d4d4d8));
  overflow-wrap: anywhere;
}
/* Floating Save Toast */
.dsh-bb-toast {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 1200;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(380px, calc(100vw - 32px));
  padding: 8px 13px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#d4d4d8, #363842));
  background: var(--dsw-alias-bg-layer-1, light-dark(#ffffff, #22242b));
  color: var(--dsw-alias-label-primary, light-dark(#18181b, #f4f4f5));
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  font-size: 12.5px;
  font-weight: 500;
}
.dsh-bb-toast[data-state="saved"] {
  border-color: light-dark(#a7f3d0, rgba(16, 185, 129, 0.35));
}
.dsh-bb-toast[data-state="error"] {
  border-color: light-dark(#fca5a5, rgba(239, 68, 68, 0.45));
  background: light-dark(#fef2f2, #2b181a);
  color: light-dark(#991b1b, #fecaca);
}
.dsh-bb-toast-icon {
  display: inline-flex;
  align-items: center;
  flex: none;
  color: light-dark(#10b981, #34d399);
}
.dsh-bb-toast[data-state="error"] .dsh-bb-toast-icon {
  color: light-dark(#dc2626, #f87171);
}
.dsh-bb-toast-dismiss {
  border: 0;
  background: transparent;
  color: inherit;
  opacity: 0.72;
  cursor: pointer;
  padding: 2px 4px;
  font-size: 14px;
  line-height: 1;
}
.dsh-bb-toast-dismiss:hover { opacity: 1; }
/* Vault cards and controls */
.dsh-bb-settings .dsh-bb-vault-card { padding: 10px 12px; margin: 8px 0; gap: 12px; flex-wrap: wrap; border: 1px solid var(--dsw-alias-border-l2, light-dark(#e4e4e7, #2b2d35)); border-radius: 10px; background: var(--dsw-alias-bg-layer-2, light-dark(#fafafa, #1e2026)); }
.dsh-bb-settings .dsh-bb-danger:hover:not(:disabled) { background: color-mix(in srgb, currentColor 14%, transparent) !important; }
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
  background: var(--dsw-alias-border-l3, light-dark(#d4d4d8, #3f3f46));
  color: var(--dsw-alias-switch-thumb, #ffffff);
  cursor: inherit;
  transition: background-color .14s ease;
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
  transition: transform .14s ease;
}
.dsh-bb-switch:checked {
  background: var(--dsw-alias-brand-primary, light-dark(#2563eb, #3b82f6));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
}
.dsh-bb-switch:checked::after { transform: translateX(16px); }
.dsh-bb-switch:disabled { opacity: .55; }
.dsh-bb-settings :is(button, input, textarea, select, summary):focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, light-dark(#2563eb, #60a5fa));
  outline-offset: 2px;
}
.dsh-bb-settings summary { cursor: pointer; padding: 5px 0; }
.dsh-bb-settings .dsh-bb-dd { flex: 0 1 auto; margin: 0; }
.dsh-bb-settings .dsh-bb-row > .dsh-bb-dd { min-width: 0; max-width: 72%; }
.dsh-bb-settings .dsh-bb-storage button:enabled:hover { background: var(--dsw-alias-interactive-bg-hover, light-dark(#f4f4f5, #303136)) !important; }
.dsh-bb-settings .dsh-bb-dd-btn {
  min-height: 34px;
  padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l2, light-dark(#d4d4d8, #363842));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-module-platform, light-dark(#f4f4f5, #23252c));
}
.dsh-bb-settings .dsh-bb-dd-list { left: auto; right: 0; }
.dsh-bb-settings .dsh-bb-input {
  box-sizing: border-box;
  width: 100%;
  min-height: 34px;
  padding: 6px 10px;
  border: 1px solid var(--dsw-alias-border, light-dark(#d4d4d8, #363842));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, light-dark(#ffffff, #141519));
  color: var(--dsw-alias-label-primary, light-dark(#18181b, #f4f4f5));
  font: inherit;
  font-size: 13px;
  transition: border-color .12s ease, box-shadow .12s ease;
}
.dsh-bb-settings .dsh-bb-input:focus {
  border-color: var(--dsw-alias-brand-primary, light-dark(#2563eb, #3b82f6));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 18%, transparent);
  outline: none;
}
.dsh-bb-settings fieldset { min-inline-size: 0; }
.dsh-bb-settings textarea { resize: vertical; }
.dsh-bb-row {
  border-radius: 8px;
  padding: 7px 9px;
  color: var(--dsw-alias-label-primary, inherit);
  transition: background-color .12s ease;
}
.dsh-bb-toggle:hover:not(:has(:disabled)) {
  background: var(--dsw-alias-interactive-bg-hover, light-dark(rgba(0,0,0,.03), rgba(255,255,255,.04)));
}
.dsh-bb-toggle:active:not(:has(:disabled)) {
  background: var(--dsw-alias-interactive-bg-active, light-dark(rgba(0,0,0,.06), rgba(255,255,255,.07)));
}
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
.dsh-bb-dd-opt:hover,
.dsh-bb-dd-opt[data-active="true"] {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.18));
}
.dsh-bb-dd-opt[aria-selected="true"] { font-weight: 600; }

/* Live-view panel. Fixed layer rather than a slot: the host has no stable slot for an extra
   surface over the conversation, and a layer works in every layout including a phone. */
.dsh-bw-watch {
  position: fixed; right: 16px; bottom: 16px; font-family: inherit;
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
  border: 1px solid var(--dsw-alias-border, rgba(128,128,128,.35)); border-radius: 10px;
  /* --dsw-alias-bg-elevated does not exist in the theme this ships against; bg-layer-2 is used. */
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
  border: 1px solid var(--dsw-alias-border, rgba(128,128,128,.45)); border-radius: 6px;
  background: var(--dsw-alias-interactive-bg, rgba(128,128,128,.12));
  color: inherit; cursor: pointer; font-size: 14px; line-height: 1; padding: 3px 7px;
}
.dsh-bw-watch-close:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.2)); }
.dsh-bw-watch-stage { background: #000; min-height: 120px; display: flex; align-items: center; justify-content: center; }
.dsh-bw-watch-img { display: block; max-width: 100%; height: auto; }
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
