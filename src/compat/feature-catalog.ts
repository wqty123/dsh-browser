/** Stable product features and the model tools that depend on them. */
import type { CarrierName } from './contracts.ts'

export type FeatureTier = 'T0' | 'T1' | 'T2' | 'T3' | 'T4'
export type PolicyGateName = 'execute' | 'download' | 'credentialRead' | 'credentialWrite' | 'agentPasswordFill' | 'remoteView' | 'history'

export interface BrowserFeature {
  readonly id: string
  readonly tier: FeatureTier
  readonly capabilities: readonly string[]
  readonly gates: readonly PolicyGateName[]
  readonly tools: readonly string[]
  readonly fallback?: { readonly feature: string; readonly carrier: CarrierName; readonly automatic: boolean }
}

const feature = (entry: BrowserFeature): BrowserFeature => Object.freeze({ ...entry, capabilities: Object.freeze(entry.capabilities), gates: Object.freeze(entry.gates), tools: Object.freeze(entry.tools) })

export const BROWSER_FEATURES = Object.freeze([
  feature({ id: 'plugin.load', tier: 'T0', capabilities: ['plugin-host'], gates: [], tools: [] }),
  feature({ id: 'settings.read', tier: 'T0', capabilities: ['settings'], gates: [], tools: [] }),
  feature({ id: 'settings.write', tier: 'T0', capabilities: ['settings'], gates: [], tools: [] }),
  feature({ id: 'diagnostics.report', tier: 'T0', capabilities: ['diagnostics'], gates: [], tools: ['dsh_browser_doctor'] }),
  feature({ id: 'browser.guidance', tier: 'T0', capabilities: [], gates: [], tools: ['dsh_browser_help', 'dsh_browser_load_tools'] }),
  feature({ id: 'panel.open', tier: 'T1', capabilities: ['panel'], gates: [], tools: ['dsh_browser_open'] }),
  feature({ id: 'panel.navigate', tier: 'T1', capabilities: ['panel-navigation'], gates: [], tools: ['dsh_browser_open', 'dsh_browser_back', 'dsh_browser_forward', 'dsh_browser_refresh'] }),
  feature({ id: 'reference.manual', tier: 'T1', capabilities: ['reference-service'], gates: [], tools: ['dsh_browser_reference_capture', 'dsh_browser_reference_reveal', 'dsh_browser_reference_list'] }),
  feature({ id: 'browser.navigate', tier: 'T2', capabilities: ['cdp', 'liveSnapshot'], gates: [], tools: ['dsh_browser_open', 'dsh_browser_back', 'dsh_browser_forward', 'dsh_browser_refresh', 'dsh_browser_history', 'dsh_browser_replay', 'dsh_browser_visited', 'dsh_browser_wait'], fallback: { feature: 'panel.navigate', carrier: 'webPanel', automatic: false } }),
  feature({ id: 'browser.webFetch', tier: 'T1', capabilities: [], gates: [], tools: ['dsh_browser_web_fetch', 'dsh_browser_web_fetch_batch'] }),
  feature({ id: 'browser.artifactRead', tier: 'T0', capabilities: [], gates: [], tools: ['dsh_browser_read_artifact'] }),
  feature({ id: 'browser.observe', tier: 'T2', capabilities: ['cdp', 'liveSnapshot'], gates: [], tools: ['dsh_browser_snapshot', 'dsh_browser_a11y', 'dsh_browser_content', 'dsh_browser_find', 'dsh_browser_locate', 'dsh_browser_scrape', 'dsh_browser_state', 'dsh_browser_login_status', 'dsh_browser_checkout_evidence', 'dsh_browser_console', 'dsh_browser_network', 'dsh_browser_network_request', 'dsh_browser_wait_for_response', 'dsh_browser_data_sources', 'dsh_browser_fetch_json', 'dsh_browser_assert', 'dsh_browser_challenge'] }),
  feature({ id: 'browser.screenshot', tier: 'T2', capabilities: ['cdp', 'screenshot'], gates: [], tools: ['dsh_browser_screenshot'] }),
  feature({ id: 'browser.interaction', tier: 'T2', capabilities: ['cdp', 'interaction'], gates: [], tools: ['dsh_browser_click', 'dsh_browser_input', 'dsh_browser_type', 'dsh_browser_key', 'dsh_browser_scroll', 'dsh_browser_select', 'dsh_browser_fill', 'dsh_browser_check', 'dsh_browser_clear', 'dsh_browser_set_value', 'dsh_browser_get_value', 'dsh_browser_file_grant', 'dsh_browser_upload', 'dsh_browser_drag', 'dsh_browser_pointer', 'dsh_browser_hover', 'dsh_browser_dialog', 'dsh_browser_click_sequence'] }),
  feature({ id: 'browser.execute', tier: 'T2', capabilities: ['cdp'], gates: ['execute'], tools: ['dsh_browser_execute', 'dsh_browser_do'] }),
  feature({ id: 'browser.executionEngine', tier: 'T2', capabilities: ['cdp'], gates: [], tools: ['dsh_browser_code'] }),
  feature({ id: 'browser.download', tier: 'T2', capabilities: ['cdp', 'download'], gates: ['download'], tools: ['dsh_browser_download'] }),
  feature({ id: 'browser.auth', tier: 'T2', capabilities: ['cdp', 'cookies'], gates: ['credentialRead', 'credentialWrite'], tools: ['dsh_browser_auth'] }),
  feature({ id: 'browser.passwordFill', tier: 'T2', capabilities: ['cdp', 'interaction'], gates: ['agentPasswordFill'], tools: ['dsh_browser_fill_saved_login'] }),
  feature({ id: 'browser.tabs', tier: 'T2', capabilities: ['cdp', 'tabs'], gates: [], tools: ['dsh_browser_list_tabs', 'dsh_browser_switch_tab', 'dsh_browser_close_tab'] }),
  feature({ id: 'browser.session', tier: 'T2', capabilities: ['cdp'], gates: [], tools: ['dsh_browser_task_start', 'dsh_browser_task_status', 'dsh_browser_task_steer', 'dsh_browser_task_stop', 'dsh_browser_task_question', 'dsh_browser_task_answer', 'dsh_browser_session', 'dsh_browser_reset', 'dsh_browser_reset_session', 'dsh_browser_restrict', 'dsh_browser_shortcuts'] }),
  feature({ id: 'browser.takeover', tier: 'T2', capabilities: ['visible-controllable-carrier'], gates: [], tools: ['dsh_browser_request_takeover'] }),
  feature({ id: 'reference.capture', tier: 'T2', capabilities: ['cdp', 'referenceCapture'], gates: [], tools: ['dsh_browser_reference_capture'] }),
  feature({ id: 'sidebar.acquire', tier: 'T3', capabilities: ['sidebar'], gates: [], tools: [] }),
  feature({ id: 'sidebar.nativeViews', tier: 'T3', capabilities: ['nativeViews'], gates: [], tools: [] }),
  feature({ id: 'sidebar.childTabs', tier: 'T3', capabilities: ['childTabs'], gates: [], tools: ['dsh_browser_list_tabs', 'dsh_browser_switch_tab', 'dsh_browser_close_tab'] }),
  feature({ id: 'maintenance.patch', tier: 'T4', capabilities: ['host-patch'], gates: [], tools: [] }),
])

export const BROWSER_FEATURE_MAP: ReadonlyMap<string, BrowserFeature> = new Map(BROWSER_FEATURES.map(entry => [entry.id, entry]))

export function featuresForTool(tool: string): readonly BrowserFeature[] {
  return BROWSER_FEATURES.filter(entry => entry.tools.includes(tool))
}
