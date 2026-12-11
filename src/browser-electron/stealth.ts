/**
 * Built-in Electron stealth parity (issue #416): the same low-friction
 * anti-automation baseline the system-Chrome carrier already gets from
 * `--disable-blink-features=AutomationControlled`, applied to the built-in
 * Electron carrier. This is the floor, not a fingerprint spoof: no WebGL or
 * canvas noise, no API impersonation — only the markers that make an
 * otherwise ordinary browser read as "a script, not a person".
 *
 * The module is electron-free on purpose: the host wires the switches and
 * the CDP commands, and the pure pieces are unit-testable without launching
 * anything.
 */

/**
 * Strip the `Electron/<version>` token from a User-Agent string so the
 * built-in browser presents the standard Chromium UA its engine version
 * already matches. Electron's default UA is Chrome's with one extra token;
 * removing it is parity with the system browser, not a lie about what the
 * engine is. Tokens are single-space separated, so the space before the
 * token goes with it.
 */
export function cleanUserAgent(userAgent: string): string {
  return userAgent.replace(/ Electron\/\S+/u, '')
}

/**
 * Script evaluated in every new document of a built-in view. A debugging
 * host can leave `navigator.webdriver` true; an ordinary browser reports
 * false, so the guard defines the prototype getter a normal browser has —
 * but only where the marker is actually set, leaving an already-clean page
 * exactly as it was. Nothing else is touched: spoofing more than the
 * automation marker is out of scope by design (issue #416 non-goals).
 */
export const WEBDRIVER_GUARD_SOURCE = `(() => {
  try {
    if (navigator.webdriver !== true) return
    Object.defineProperty(Navigator.prototype, 'webdriver', {
      get: () => false,
      configurable: true,
    })
  } catch (error) { /* a page-defined prototype is left as it is */ }
})()`

/**
 * The CDP method and params registering the guard for one view's debugger.
 * Returned as data so the host does not duplicate the constants and the
 * tests pin the exact registration the parent will send.
 */
export function webdriverGuardCommand(): { method: string; params: { source: string } } {
  return { method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: WEBDRIVER_GUARD_SOURCE } }
}

/** Chromium switch matching the system carrier's launch argument. */
export const AUTOMATION_CONTROLLED_SWITCH = 'disable-blink-features'
export const AUTOMATION_CONTROLLED_VALUE = 'AutomationControlled'
