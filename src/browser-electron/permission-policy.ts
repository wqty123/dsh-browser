/** Built-in Electron permission policy: quiet by default, functional clipboard gestures. */

export type PermissionDecision = 'allow' | 'deny'

/**
 * Decide one Chromium permission request.
 *
 * This carrier has no browser-style permission prompt. Electron's default would silently grant
 * privileged requests, which is not acceptable for a browser an agent can navigate to arbitrary
 * pages. Requests therefore fail closed. The carve-outs are Chromium's gesture-scoped sanitized
 * clipboard write, so ordinary "Copy code" buttons keep working, and ordinary fullscreen, which
 * already requires transient activation and is expected everyday video behavior. Notifications
 * are denied explicitly because they are the unsolicited-popup case this policy exists to silence.
 */
export function permissionDecision(permission: string): PermissionDecision {
  if (permission === 'clipboard-sanitized-write' || permission === 'fullscreen') return 'allow'
  return 'deny'
}
