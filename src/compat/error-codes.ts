/** Stable machine-routable browser compatibility errors and user actions. */

export interface BrowserErrorTaxonomyEntry {
  readonly code: string
  readonly reasonCode: string
  readonly messageKey: string
  readonly userAction?: 'choose-chrome' | 'choose-edge' | 'install-bridge' | 'enable-download' | 'enable-execute' | 'open-settings' | 'retry' | 'report-compatibility'
}

const entry = (code: string, reasonCode: string, messageKey: string, userAction?: BrowserErrorTaxonomyEntry['userAction']): BrowserErrorTaxonomyEntry => Object.freeze({ code, reasonCode, messageKey, ...(userAction === undefined ? {} : { userAction }) })

export const BROWSER_ERROR_TAXONOMY = Object.freeze([
  entry('BROWSER_CARRIER_CAPABILITY_UNAVAILABLE', 'carrier-capability-unavailable', 'compat.error.carrierCapability', 'report-compatibility'),
  entry('BROWSER_PANEL_UNAVAILABLE', 'panel-unavailable', 'compat.error.panelUnavailable', 'choose-chrome'),
  entry('BROWSER_SURFACE_UNAVAILABLE', 'surface-unavailable', 'compat.error.surfaceUnavailable', 'choose-chrome'),
  entry('BROWSER_PROVIDER_UNAVAILABLE', 'provider-unavailable', 'compat.error.providerUnavailable', 'choose-chrome'),
  entry('BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE', 'configured-provider-unavailable', 'compat.error.configuredProviderUnavailable', 'open-settings'),
  entry('BROWSER_BRIDGE_VERSION_MISMATCH', 'bridge-version-mismatch', 'compat.error.bridgeVersionMismatch', 'install-bridge'),
  entry('BROWSER_BRIDGE_PROTOCOL_MISMATCH', 'bridge-protocol-mismatch', 'compat.error.bridgeProtocolMismatch', 'install-bridge'),
  entry('BROWSER_BRIDGE_OUTDATED', 'bridge-outdated', 'compat.error.bridgeOutdated', 'install-bridge'),
  entry('BROWSER_NATIVE_SURFACE_UNAVAILABLE', 'native-surface-unavailable', 'compat.error.nativeSurfaceUnavailable', 'install-bridge'),
  entry('BROWSER_NATIVE_CHILD_UNAVAILABLE', 'native-child-unavailable', 'compat.error.nativeChildUnavailable', 'choose-chrome'),
  entry('BROWSER_EXECUTE_DISABLED', 'execute-gate-off', 'compat.error.executeDisabled', 'enable-execute'),
  entry('BROWSER_DOWNLOAD_DISABLED', 'download-gate-off', 'compat.error.downloadDisabled', 'enable-download'),
  entry('BROWSER_DOWNLOAD_UNSUPPORTED', 'download-unsupported', 'compat.error.downloadUnsupported', 'choose-chrome'),
  entry('BROWSER_AUTH_DISABLED', 'credential-read-gate-off', 'compat.error.authDisabled', 'open-settings'),
  entry('BROWSER_AUTH_WRITE_DISABLED', 'credential-write-gate-off', 'compat.error.authWriteDisabled', 'open-settings'),
  entry('BROWSER_CREDENTIAL_HANDLE_INVALID', 'credential-handle-invalid', 'compat.error.credentialHandleInvalid', 'retry'),
  entry('BROWSER_HANDLE_INVALID', 'handle-invalid', 'compat.error.handleInvalid', 'retry'),
  entry('BROWSER_HANDLE_STALE', 'handle-stale', 'compat.error.handleStale', 'retry'),
  entry('BROWSER_SESSION_UNKNOWN', 'session-unknown', 'compat.error.sessionUnknown', 'retry'),
  entry('BROWSER_TAB_UNKNOWN', 'tab-unknown', 'compat.error.tabUnknown', 'retry'),
  entry('BROWSER_TAKEOVER_PENDING', 'takeover-pending', 'compat.error.takeoverPending'),
  entry('BROWSER_TOOL_FAILED', 'tool-failed', 'compat.error.toolFailed', 'retry'),
])

export const BROWSER_ERROR_CODES: ReadonlySet<string> = new Set(BROWSER_ERROR_TAXONOMY.map(item => item.code))
