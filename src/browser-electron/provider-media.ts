import { DEFAULT_OPERATION_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { writeFileNoReplace } from './file-write.ts'
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path'
import type { BrowserDownloadNetworkEvidence, BrowserDownloadProvenance, BrowserDownloadResult, BrowserScreenshotRequest, BrowserSessionId, ExportedCookie } from '../browser/types.ts'
import { BrowserError } from '../browser/types.ts'
import { PROVIDER_TIMEOUTS, CDP_PAGE_CAPTURE_SCREENSHOT, layoutCssZoom, layoutDeviceScale, layoutSize, toExportedCookies, toCdpCookie, withTimeout, operationCommandOptions } from './provider-core.ts'
import { ProviderInteraction } from './provider-interaction.ts'
import { classifyCarrierCookies, inspectCookieMetadata, type CarrierCookieInspection } from './cookie-inspection.ts'

/**
 * Whether a directory entry exists at `path`, judging the ENTRY rather than what it
 * points at.
 *
 * `existsSync` follows links, so a DANGLING symlink — a link whose target does not
 * exist — reads as "nothing here", and a write to that path creates the target
 * instead: outside `downloadDir` whenever the link points out of it. `lstatSync`
 * sees the link itself, which is the only correct answer to "is this name free".
 * @param path - the path to judge.
 * @returns true when any entry (file, directory, link) occupies the name.
 */
function entryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

export async function downloadEvidence(path: string, signal?: AbortSignal): Promise<Pick<BrowserDownloadResult, 'bytes' | 'sha256'>> {
  signal?.throwIfAborted()
  const hash = createHash('sha256')
  let bytes = 0
  const stream = createReadStream(path)
  const abort = (): void => {
    const reason = signal?.reason instanceof Error ? signal.reason : new Error('browser: download cancelled')
    stream.destroy(reason)
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted()
      bytes += chunk.length
      hash.update(chunk)
    }
    signal?.throwIfAborted()
    return { bytes, sha256: hash.digest('hex') }
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

/**
 * Validate carrier-reported network evidence and bind it to the artifact hash.
 * The evidence crosses process boundaries for some carriers, so every field is checked rather
 * than trusted structurally. A digest mismatch is fail-closed: the file may exist, but the tool
 * must never present unverified bytes as network provenance.
 */
export function downloadProvenance(
  transfer: BrowserDownloadNetworkEvidence | void,
  artifact: Pick<BrowserDownloadResult, 'bytes' | 'sha256'>,
): BrowserDownloadProvenance | undefined {
  if (transfer === undefined || artifact.bytes === undefined || artifact.sha256 === undefined) return undefined
  const mechanism = transfer.mechanism
  if (mechanism !== 'browser-session-network') return undefined
  if (!/^https?:\/\/[^/]+$/u.test(String(transfer.finalOrigin))) return undefined
  if (!Number.isInteger(transfer.status) || transfer.status < 100 || transfer.status > 599) return undefined
  if (transfer.redirected !== true && transfer.redirected !== false) return undefined
  if (!Number.isSafeInteger(transfer.bytes) || transfer.bytes < 0 || !/^[0-9a-f]{64}$/u.test(String(transfer.sha256))) return undefined
  if (transfer.bytes !== artifact.bytes || transfer.sha256 !== artifact.sha256) {
    throw new Error('browser: downloaded file bytes do not match the carrier\'s network evidence')
  }
  return {
    mechanism,
    finalOrigin: transfer.finalOrigin,
    status: transfer.status,
    redirected: transfer.redirected,
    networkVerified: true,
  }
}

/**
 * The real path of the deepest existing ancestor of `path` — `path` itself when it
 * exists, otherwise the nearest directory above it that does.
 *
 * `resolve()` normalizes `..` but never follows a link, so nothing textual can tell
 * that `<downloadDir>/link/x.png` leaves the directory through `link`. The first
 * ancestor that exists (judged by lstat, so a dangling link counts — the write would
 * go through it) is the last component whose real location still determines where
 * the bytes land, so that is the one to resolve and check.
 * @param path - an absolute path that may not exist yet.
 * @returns the resolved real path of its deepest existing ancestor.
 */
function realAncestorOf(path: string): string {
  let current = path
  for (let depth = 0; depth < 64; depth += 1) {
    if (entryExists(current)) {
      try {
        return realpathSync(current)
      } catch {
        // The entry vanished between the two calls, or cannot be resolved: the
        // textual path is the best available answer, and the write reports the rest.
        return current
      }
    }
    const parent = dirname(current)
    if (parent === current) return current
    current = parent
  }
  return current
}

/**
 * Bounds for one passive preview frame.
 *
 * The design's numbers (issue #34): viewport only, JPEG quality 70, fit inside 1280x720 without
 * enlarging, and a 2 s capture ceiling so a stuck frame ends the viewer's wait instead of piling up
 * behind the control queue. These are deliberately not configurable in v1 — one canonical spec per
 * target is what lets several viewers share a single capture.
 */
const PREVIEW_CAPTURE_MS = 2_000

const PREVIEW_QUALITY = 70

const PREVIEW_MAX_WIDTH = 1280

const PREVIEW_MAX_HEIGHT = 720

const EXECUTABLE_EXTENSIONS = new Set([
  'appimage', 'bat', 'cmd', 'com', 'cpl', 'deb', 'dmg', 'exe', 'hta', 'jar', 'js', 'msi',
  'pkg', 'ps1', 'rpm', 'scr', 'sh', 'vb', 'vbe', 'vbs', 'wsf', 'wsh',
])

const WINDOWS_DEVICE_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 10 }, (_, index) => `COM${index}`),
  ...Array.from({ length: 10 }, (_, index) => `LPT${index}`),
])

/**
 * The filename a Windows filesystem would create for admission purposes.
 * Windows silently removes trailing dots and spaces from every final component, so
 * policy must classify the normalized name rather than the caller's spelling.
 */
function windowsNormalizedName(path: string): string {
  return (path.split(/[\\/]/).pop() ?? '').replace(/[. ]+$/u, '')
}

function downloadExtension(path: string): string {
  const name = windowsNormalizedName(path)
  const match = /\.([A-Za-z0-9][A-Za-z0-9+-]{0,15})$/.exec(name)
  return match?.[1]?.toLowerCase() ?? ''
}

/**
 * Why a save path's final component cannot be admitted under Windows semantics.
 *
 * This check is deliberately platform-independent. `writeFileNoReplace` and the executable
 * denylist are security boundaries whose meanings must not change with the host OS, and a
 * spelling such as `evil.exe.` is both an executable-policy bypass and a no-overwrite ambiguity
 * on Windows (`evil.exe` is the entry the filesystem actually addresses).
 * @param file - resolved candidate file path.
 * @returns the refusal reason, or undefined for a portable name.
 */
export function windowsSaveNameProblem(file: string): string | undefined {
  const portable = file.split(/[\\/]/).pop() ?? ''
  if (portable === '') return 'the final path component is empty'
  // On POSIX a backslash can be a literal filename character even though Windows parses it as
  // a separator. That split spelling is exactly the ambiguity the admission gate must not guess about.
  if (basename(file) !== portable) return 'its basename changes when both path separator spellings are honored'
  const normalized = portable.replace(/[. ]+$/u, '')
  if (normalized !== portable) return 'Windows silently removes trailing dots or spaces from the filename'
  if (/[<>:"|?*\u0000-\u001f]/u.test(portable)) return 'the filename is not valid on Windows (or names an alternate data stream)'
  const device = normalized.split('.')[0]?.toUpperCase() ?? ''
  if (WINDOWS_DEVICE_NAMES.has(device)) return 'the filename uses a reserved Windows device name'
  return undefined
}

export abstract class ProviderMedia extends ProviderInteraction {
  /**
   * Admit a caller-supplied save path for a file the browser writes to disk.
   * ONE gate for both `dsh_browser_download` and `dsh_browser_screenshot`: the path
   * must be absolute, must resolve inside `downloadDir`, and must not already
   * exist. Without it a prompt-injected agent could write — or silently
   * replace — any file the DSH process can reach, which also escapes the file
   * sandbox every other tool in the set runs under.
   * @param savePath - the caller's target path.
   * @param kind - the operation, used in the error code and message.
   * @returns the resolved absolute target path.
   * @throws BrowserError when the path is relative, outside the directory, or occupied.
   */
  private admitSavePath(savePath: string, kind: 'download' | 'screenshot'): string {
    const code = kind === 'download' ? 'BROWSER_DOWNLOAD_BLOCKED' : 'BROWSER_SCREENSHOT_BLOCKED'
    if (!isAbsolute(savePath)) {
      throw new BrowserError(`browser: ${kind} savePath must be an absolute path`, code)
    }
    const file = resolve(savePath)
    const nameProblem = windowsSaveNameProblem(file)
    if (nameProblem !== undefined) {
      throw new BrowserError(`browser: refusing ${kind} savePath "${file}": ${nameProblem}`, code)
    }
    if (this.downloadDir !== undefined) {
      const dir = resolve(this.downloadDir)
      // Windows paths are case-insensitive and resolve() does not normalize case, so there
      // the containment check folds case — otherwise %USERPROFILE%\Downloads and
      // %userprofile%\downloads would read as different roots. Everywhere else the fold is
      // REMOVED: a case-sensitive filesystem (Linux) treats /home/u/DOWNLOADS and
      // /home/u/Downloads as different directories, so folding case there let a savePath
      // that merely differed in case pass admission — a directory-confinement escape, and
      // one that mkdirSync below would then happily create.
      const fold = process.platform === 'win32' ? (value: string): string => value.toLowerCase() : (value: string): string => value
      const dirKey = fold(dir)
      const fileKey = fold(file)
      // The directory ITSELF is refused, not accepted: a save path that IS downloadDir names
      // a directory, so there is no file to write — and mkdirSync would have created the
      // directory when it did not exist. Two paths are "inside" only when the file path is
      // strictly below the directory, which the separator check below already expresses.
      if (!fileKey.startsWith(dirKey + fold(sep))) {
        throw new BrowserError(`browser: ${kind} savePath must be inside downloadDir "${dir}"`, code)
      }
      // The check above is textual, and a symlink defeats it: resolve() normalizes `..`
      // but never follows a link, so `<downloadDir>/out/x.png` passed every test above
      // while `out` pointed at a directory outside the gate — and the write then landed
      // there. Resolve the REAL location of the deepest existing ancestor (which is what
      // decides where the bytes go) and require it to be inside the real directory too.
      // A legitimate path is unaffected: its ancestor resolves to the directory itself.
      //
      // The directory is created first so that it can be resolved at all — mkdirSync is a
      // no-op for one that already exists — and a directory that cannot be created or
      // resolved falls back to its textual form, leaving the real filesystem error to the
      // write instead of inventing one here.
      let realDir: string
      try {
        mkdirSync(dir, { recursive: true })
        realDir = fold(realpathSync(dir))
      } catch {
        realDir = fold(dir)
      }
      const realAncestor = fold(realAncestorOf(file))
      if (realAncestor !== realDir && !realAncestor.startsWith(realDir + fold(sep))) {
        throw new BrowserError(`browser: ${kind} savePath resolves outside downloadDir "${dir}" (a symlink leaves it)`, code)
      }
    }
    // Never replace an existing file: its previous content is unrecoverable,
    // and the admitted directory may hold files the human put there. A new
    // name is one tool call away.
    //
    // Judged with lstat (see {@link entryExists}), not existsSync: existsSync FOLLOWS
    // links, so a DANGLING symlink read as "nothing here" and the write below created
    // its target — outside the directory whenever the link pointed out of it. It is the
    // directory entry that has to be free, whatever that entry points at.
    if (entryExists(file)) {
      throw new BrowserError(`browser: refusing to overwrite existing file "${file}" — use another name`, code)
    }
    return file
  }

  /**
   * Download an HTTP(S) URL with the session's cookies to a local file.
   * Admission is the shared {@link admitSavePath} gate. The carrier downloads
   * with its own authenticated browser session. Both admitted paths and screenshots are confined
   * to `downloadDir`, so a prompt-injected agent cannot write arbitrary
   * machine paths.
   * @param session - the session whose cookies are used.
   * @param request - the URL plus the absolute target path.
   * @param signal - optional cancellation.
   * @returns the path the file was written to.
   */
  async download(session: BrowserSessionId, request: { readonly url: string; readonly savePath: string }, signal?: AbortSignal): Promise<BrowserDownloadResult> {
    // Before admission, and before the session is even resolved: a switched-off action is
    // not a path problem, and the caller should hear the real reason.
    this.assertActionAllowed('download')
    const s = this.session(session)
    const { handle } = this.activeTab(s)
    signal?.throwIfAborted()
    // URL admission: HTTP(S) only (mirrors the navigation guard). The seam
    // intentionally does not block private/localhost targets — a shared real
    // browser legitimately reaches local dev servers.
    let parsed: URL
    try {
      parsed = new URL(request.url)
    } catch {
      throw new BrowserError(`browser: refusing download of unparseable URL "${request.url}"`, 'BROWSER_DOWNLOAD_BLOCKED')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BrowserError(`browser: refusing download of non-HTTP(S) URL "${request.url}"`, 'BROWSER_DOWNLOAD_BLOCKED')
    }
    // savePath admission: the shared gate — absolute, inside `downloadDir`,
    // and never an existing file. Screenshots use the very same one.
    const savePath = this.admitSavePath(request.savePath, 'download')
    const execution = this.executionSource
    const policy = (execution?.live())?.preferences.downloads ?? { allowExecutables: false, allowedExtensions: [] as readonly string[] }
    const extension = downloadExtension(savePath)
    if (policy.allowedExtensions.length > 0 && !policy.allowedExtensions.includes(extension)) {
      throw new BrowserError(`browser: download extension "${extension || '(none)'}" is outside the operator allowlist`, 'BROWSER_DOWNLOAD_BLOCKED')
    }
    if (policy.allowExecutables !== true && EXECUTABLE_EXTENSIONS.has(extension)) {
      throw new BrowserError(`browser: refusing executable or script download extension ".${extension}" (enable executable downloads in settings)`, 'BROWSER_DOWNLOAD_BLOCKED')
    }
    const downloadable = handle
    if (typeof downloadable.download !== 'function') {
      throw new BrowserError('browser: the selected carrier does not provide file downloads', 'BROWSER_DOWNLOAD_UNSUPPORTED')
    }
    // The child fetches and writes the file; a slow/hung network can block
    // it well past the tool budget, so bound it. NOTE: unlike CDP calls,
    // there is no child-side abort mechanism for the RPC download — when the
    // parent's timeout fires the child continues writing. The parent's pending
    // entry is cleaned up (the promise settles) and the child's eventual
    // reply is harmlessly consumed by the RPC layer.
    const timeoutMs = PROVIDER_TIMEOUTS.download
    const cancellation = new AbortController()
    const transfer = await withTimeout(
      downloadable.download(request.url, savePath, operationCommandOptions(timeoutMs, cancellation.signal)),
      timeoutMs,
      signal,
      `browser: download timed out after ${timeoutMs}ms`,
      () => cancellation.abort(),
    )
    let evidence: Pick<BrowserDownloadResult, 'bytes' | 'sha256'> = {}
    try {
      evidence = await downloadEvidence(savePath, signal)
    } catch (error) {
      if (signal?.aborted === true) throw error
      // The file itself is the primary artifact. Evidence omission is explicit in the result shape;
      // deleting an otherwise successful download because a local hash read failed would be worse.
    }
    const provenance = downloadProvenance(transfer, evidence)
    this.record(s, 'download', { url: request.url, savePath }, true, { result: savePath, ...evidence, ...(provenance === undefined ? {} : { provenance }) })
    return { path: savePath, ...evidence, ...(provenance === undefined ? {} : { provenance }) }
  }

  /**
   * Inspect cookie metadata for one origin through an already live carrier session.
   * This never opens a browser just to answer a settings diagnostic.
   */
  async inspectCookiesForOrigin(origin: string): Promise<CarrierCookieInspection> {
    const sessions = [...this.sessions.values()]
    const referenced = this.referenceSession === undefined ? undefined : this.sessions.get(this.referenceSession)
    const s = referenced ?? sessions[0]
    if (s === undefined) {
      return { state: 'carrier-session-required', detail: 'open or adopt a browser page before inspecting the active carrier' }
    }
    try {
      const target = new URL(origin)
      const active = s.tabs[s.activeIndex]
      const candidates = [active, ...s.tabs.filter(tab => tab !== active)]
        .filter((tab): tab is NonNullable<typeof tab> => tab !== undefined && tab.failure === undefined)
      let attempted = false
      for (const tab of candidates) {
        if (this.host.viewMaterialized?.(tab.handle) === false) continue
        attempted = true
        const options = { present: false, initialize: false } as const
        try {
          let result: Record<string, unknown>
          let coverage: 'browser-context' | 'page-url' = 'browser-context'
          try {
            result = await withTimeout(
              tab.handle.sendCommand('Storage.getCookies', {}, options),
              DEFAULT_OPERATION_TIMEOUT_MS,
              undefined,
              'browser: cookie inspection timed out',
            )
          } catch {
            coverage = 'page-url'
            const params = { urls: [target.href] }
            try {
              result = await withTimeout(
                tab.handle.sendCommand('Network.getCookies', params, options),
                DEFAULT_OPERATION_TIMEOUT_MS,
                undefined,
                'browser: cookie inspection timed out',
              )
            } catch {
              result = await withTimeout(
                tab.handle.sendCommand('Network.getCookies', { ...params, metadataOnly: true }, options),
                DEFAULT_OPERATION_TIMEOUT_MS,
                undefined,
                'browser: cookie inspection timed out',
              )
            }
          }
          const cookies = Array.isArray(result.cookies) ? result.cookies : []
          return { coverage, ...classifyCarrierCookies(inspectCookieMetadata(cookies, target)) }
        } catch {
          // Try the session's other live pages before declaring the carrier unavailable.
        }
      }
      if (!attempted) {
        return { state: 'carrier-session-required', detail: 'the active browser carrier has no live page to inspect' }
      }
    } catch {
      // Fall through to the truthful generic carrier failure below.
    }
    return { state: 'carrier-unavailable', detail: 'the active browser carrier could not be inspected' }
  }

  /**
   * Export the session's cookies (login state) as serializable objects.
   * Self-hosted only; the desktop shell's embedded views use the real profile.
   */
  async flushAuth(session: BrowserSessionId): Promise<readonly ExportedCookie[]> {
    // The settings panel offers "allow the agent to read cookies / export login state".
    // Until now nothing read that switch, so turning it off changed nothing at all —
    // the tool exported every cookie regardless.
    if ((this.executionSource?.live())?.policy.gates.credentialRead === false) {
      throw new BrowserError('browser: reading cookies is switched off in settings (Browser → credentials)', 'BROWSER_AUTH_DISABLED')
    }
    const s = this.session(session)
    const { handle } = this.activeTab(s)
    const timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS
    // The self-hosted carrier has a native path (the child reads its own session), which
    // is worth preferring: it reports exactly what the browser persisted.
    const native = handle
    if (typeof native.flushAuth === 'function') {
      const cookies = await withTimeout(native.flushAuth(), timeoutMs, undefined, `browser: auth export timed out after ${timeoutMs}ms`)
      this.record(s, 'flushAuth', {}, true, { result: `${cookies.length} cookies` })
      return cookies
    }
    // Every other carrier drives a real browser over CDP, and cookies are part of CDP —
    // the sidebar goes through the shell's webContents.debugger, an installed Chrome or
    // Edge is the browser itself. So this works everywhere rather than only self-hosted.
    // Scoped to the page this session is on. The jar itself is SHARED on purpose — every
    // window and every task drives the same browser, so signing in once works everywhere,
    // which is the whole point of "use your own browser". What must not be shared is the
    // HANDING OVER: an unfiltered read puts every domain every task has visited, plus
    // whatever the human is signed into, in front of one task's caller. Least exposure,
    // not isolation.
    //
    // Two corrections to the previous attempt. It called Storage.getCookies with a `urls`
    // parameter, but that method takes only browserContextId and ignores everything else, so
    // the filter did nothing and the whole jar was still exported; `urls` belongs to
    // Network.getCookies. And it silently fell back to an unfiltered read when the page URL
    // was unavailable — an error path that asked for MORE than the normal one. Both are
    // fixed: the method that honours the filter, and a failure that refuses instead of
    // widening.
    const cookiesUrl = await this.currentUrl(handle).catch(() => '')
    if (cookiesUrl === '') {
      throw new BrowserError(
        'browser: cannot export cookies without knowing which page this session is on — the URL was unavailable, and reading the whole cookie jar would expose every other session\'s logins',
        'BROWSER_AUTH_SCOPE_UNKNOWN',
      )
    }
    const result = await withTimeout(
      handle.sendCommand('Network.getCookies', { urls: [cookiesUrl] }),
      timeoutMs,
      undefined,
      `browser: auth export timed out after ${timeoutMs}ms`,
    )
    const cookies = toExportedCookies(result.cookies)
    this.record(s, 'flushAuth', {}, true, { result: `${cookies.length} cookies (CDP)` })
    return cookies
  }

  /** Import cookies into the session (restore login state). Self-hosted only. */
  async restoreAuth(session: BrowserSessionId, cookies: readonly ExportedCookie[]): Promise<number> {
    // Restore WRITES cookies, so it answers to the write switch — not to
    // `credentials.allowRead`. It used to consult the read switch and report "reading
    // cookies is switched off", which is both the wrong gate and the wrong sentence: an
    // operator who allowed reading but wanted logins left alone had no switch at all,
    // and one who turned reading off lost the restore path for the wrong reason.
    this.assertActionAllowed('credentialWrite')
    const s = this.session(session)
    const { handle } = this.activeTab(s)
    const timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS
    const native = handle
    if (typeof native.restoreAuth === 'function') {
      const restored = await withTimeout(native.restoreAuth(cookies), timeoutMs, undefined, `browser: auth restore timed out after ${timeoutMs}ms`)
      this.record(s, 'restoreAuth', { count: cookies.length }, true, { result: `${restored} cookies` })
      return restored
    }
    // CDP again, for the same reason as the export: any carrier that drives a real
    // browser can set cookies on it. Storage.setCookies needs the cookie fields spelled
    // the CDP way, including the sameSite spelling and seconds rather than milliseconds.
    //
    // toCdpCookie returns undefined for a cookie it cannot place (no usable domain), and
    // `cookies.map(...)` passed that undefined straight through: the array then held a
    // JSON `null`, CDP rejected the WHOLE call, and every valid cookie failed with an error
    // naming none of them. Filter the unusable ones out and say how many went.
    const mapped = cookies.map(toCdpCookie)
    const convertible = mapped.filter((cookie): cookie is Record<string, unknown> => cookie !== undefined)
    const dropped = mapped.length - convertible.length
    if (dropped > 0) {
      process.stderr.write(`[dsh-browser] restoreAuth: dropped ${dropped} of ${mapped.length} cookie(s) with no usable domain; the rest were still restored\n`)
    }
    await withTimeout(
      handle.sendCommand('Storage.setCookies', { cookies: convertible }),
      timeoutMs,
      undefined,
      `browser: auth restore timed out after ${timeoutMs}ms`,
    )
    // Storage.setCookies returns nothing, so the count comes from what was actually sent.
    // An earlier version read result.cookies here; it was always undefined and rendered as
    // "Restored 0 cookies." even though the write had succeeded.
    const restored = convertible.length
    this.record(s, 'restoreAuth', { count: cookies.length, dropped }, true, { result: `${restored} cookies (CDP)${dropped > 0 ? `; ${dropped} dropped` : ''}` })
    return restored
  }

  /**
   * Capture the active page WITHOUT presenting it.
   *
   * `screenshot` calls `showActive()` before capturing, and that is right for a tool whose point is
   * that the human sees what the model just captured. It is also what makes that path unusable for a
   * live preview: presenting on every frame would move focus, switch tabs and expand windows on the
   * host's screen — exactly the side effects a viewer must not cause (issue #34).
   *
   * So this does the capture and nothing else. Deliberately narrow: viewport only, JPEG at the
   * preview defaults, a short timeout, no save path, no history entry, no carrier recovery. A
   * preview that rebuilt a vanished carrier would make watching a way to start a browser, which the
   * design forbids: no page means "nothing to watch", not "open one".
   * @param session - the session whose active page to capture.
   * @returns the encoded image and its dimensions; throws BROWSER_PREVIEW_UNAVAILABLE when the page
   *   is not painted, which the caller turns into a "paused" state rather than an error.
   */
  async capturePassive(session: BrowserSessionId): Promise<{
    readonly dataUrl: string
    readonly width?: number
    readonly height?: number
  }> {
    const s = this.session(session)
    const { handle } = this.activeTab(s)
    const timeoutMs = PREVIEW_CAPTURE_MS
    const timeoutMessage = `browser: preview capture timed out after ${timeoutMs}ms`
    // The self-hosted carrier encodes in the child from a NativeImage; it is the only path that can
    // produce JPEG under Electron 43, whose CDP JPEG encoder hangs.
    if (typeof handle.capture === 'function') {
      const shot = await withTimeout(
        handle.capture({
          format: 'jpeg',
          quality: PREVIEW_QUALITY,
          maxWidth: PREVIEW_MAX_WIDTH,
          maxHeight: PREVIEW_MAX_HEIGHT,
        }),
        timeoutMs,
        undefined,
        timeoutMessage,
      )
      if (shot.base64 === '') {
        // A hidden or minimized window is not a failure to report as one: the design says the
        // viewer shows pause and does not open a window to fix it.
        throw new BrowserError(
          'browser: preview unavailable (the page is not painted; the window may be hidden or minimized)',
          'BROWSER_PREVIEW_UNAVAILABLE',
        )
      }
      return {
        dataUrl: `data:${shot.mime};base64,${shot.base64}`,
        ...shot.width !== undefined && shot.height !== undefined
          ? { width: shot.width, height: shot.height }
          : {},
      }
    }
    // Real Chrome/Edge (and the sidebar): CDP. Viewport only — `captureBeyondViewport` would pull
    // the whole document, which is neither what a viewer shows nor bounded in size.
    //
    // `present: false` is load-bearing (issue #46): a preview is read-only, so it must not reach the
    // carrier's present path, which for the sidebar asks the shell to display this conversation —
    // the reported symptom was the sidebar browser panel jumping to the front when someone opened
    // the preview. A page that is not displayed now reads as "unavailable", which the route already
    // turns into the panel's paused state.
    const result = await withTimeout(
      handle.sendCommand(CDP_PAGE_CAPTURE_SCREENSHOT, {
        format: 'jpeg',
        quality: PREVIEW_QUALITY,
        fromSurface: true,
        captureBeyondViewport: false,
      }, { present: false }),
      timeoutMs,
      undefined,
      timeoutMessage,
    ) as { data?: unknown }
    const base64 = typeof result?.data === 'string' ? result.data : ''
    if (base64 === '') {
      throw new BrowserError(
        'browser: preview unavailable (the carrier returned no image)',
        'BROWSER_PREVIEW_UNAVAILABLE',
      )
    }
    return { dataUrl: `data:image/jpeg;base64,${base64}` }
  }

  /** Capture the current page, optionally full-page, PNG or JPEG, scalable. */
  async screenshot(    session: BrowserSessionId,
    request?: BrowserScreenshotRequest,
    signal?: AbortSignal,
  ): Promise<{ readonly dataUrl: string; readonly path?: string; readonly width?: number; readonly height?: number }> {
    const s = this.session(session)
    const { handle } = this.activeTab(s)
    signal?.throwIfAborted()
    const format = request?.format ?? 'png'
    let viewport: { width: number; height: number } | undefined
    // Native capturePage path (self-hosted): CDP Page.captureScreenshot can
    // hang indefinitely on a view once another (hidden) WebContentsView exists
    // in the window; capturePage is fast for visible views and resolves
    // immediately (empty) for hidden ones. JPEG and downscaling are encoded
    // in the child from the NativeImage, so this path is the only one that
    // can produce JPEG (CDP JPEG hangs on Electron 43).
    const capturable = handle
    // A region capture must go through CDP: the native NativeImage path has no
    // clip and would present/activate the window (a quiet-mode violation).
    if (request?.clip === undefined && request?.fullPage !== true && typeof capturable.capture === 'function') {
      // Ensure the target view is the visible one before capturing — unless quiet mode is on.
      // There, presenting the view is exactly what the user asked to avoid (it restores and
      // raises the window); the host switches the visible tab inside the window and, if the
      // window has no surface to capture, falls through to CDP.
      if (!this.isQuiet()) await this.present(s, signal)
      const timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS
      const shot = await withTimeout(
        capturable.capture({
          ...format === 'jpeg' ? { format, quality: request?.quality } : {},
          ...request?.maxWidth !== undefined ? { maxWidth: request.maxWidth } : {},
          ...request?.maxHeight !== undefined ? { maxHeight: request.maxHeight } : {},
          quiet: this.isQuiet(),
        }),
        timeoutMs,
        signal,
        `browser: screenshot timed out after ${timeoutMs}ms`,
      )
      if (shot.base64 === '') {
        throw new BrowserError('browser: capture returned an empty image (view not painted); retry shortly', 'BROWSER_SCREENSHOT_FAILED')
      }
      // The native capture describes the VIEW it was taken from, and that view is not always the
      // page's own layout surface: an off-screen parked window answered a full-width capture with a
      // 231×960 image while the page itself was 1254×707 (issue #140). A capture whose aspect ratio
      // disagrees with the page's layout viewport was taken from another surface, so it is replaced
      // by a CDP clip of the viewport below instead of being handed to the caller.
      const nativeCapture = await this.captureMatchesViewport(handle, shot.width, shot.height)
      if (nativeCapture.matches) return this.saveScreenshot(
        shot.base64,
        request?.savePath,
        shot.mime ?? 'image/png',
        // The child measured these after applying any downscale, and they describe the image
        // the caller receives. Without them this path — the default self-hosted one — could
        // never answer the width/height its own tool schema declares.
        {
          ...shot.width !== undefined && shot.height !== undefined ? { width: shot.width, height: shot.height } : {},
          ...nativeCapture.viewport === undefined ? {} : { viewportWidth: nativeCapture.viewport.width, viewportHeight: nativeCapture.viewport.height },
        },
      )
    }
    // Fallback: a handle without a native capture() (the sidebar, or an installed Chrome
    // or Edge) uses CDP; full-page needs `captureBeyondViewport`, which capturePage lacks.
    //
    // JPEG: Electron 43's CDP hangs on it, which is why the sidebar stays PNG. An
    // installed Chrome or Edge is the real browser and has no such defect, so it says so
    // through `supportsCdpJpeg` and gets the format it asked for, and the same for
    // downscaling, which CDP performs through a full-document clip.
    const timeoutMs = DEFAULT_OPERATION_TIMEOUT_MS
    const params: Record<string, unknown> = {}
    const region = request?.clip
    if (region !== undefined) {
      const valid = [region.x, region.y, region.width, region.height].every(
        value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8192,
      ) && region.width > 0 && region.height > 0
      if (!valid) throw new BrowserError('browser: screenshot region is out of range', 'BROWSER_SCREENSHOT_FAILED')
      // The public region is in document CSS pixels (see BrowserScreenshotRequest), while CDP's
      // clip is in device-independent pixels. They differ whenever browser zoom is not 100%.
      let zoom = 1
      try {
        zoom = layoutCssZoom(await withTimeout(
          handle.sendCommand('Page.getLayoutMetrics', {}, operationCommandOptions(timeoutMs, signal)),
          timeoutMs, signal, `browser: screenshot timed out after ${timeoutMs}ms`,
        ) as Record<string, unknown>)
      } catch (error) {
        if (signal?.aborted === true) throw error
        // Without metrics the units are unknowable; keep the historical 100% behaviour.
      }
      params.clip = { x: region.x * zoom, y: region.y * zoom, width: region.width * zoom, height: region.height * zoom, scale: 1 }
      params.fromSurface = true
      params.captureBeyondViewport = false
    }
    if (region === undefined && request?.fullPage === true) {
      // `captureBeyondViewport` captures the full scrollable content; without
      // a clip this yields the full-page image (CDP default is the viewport).
      params.captureBeyondViewport = true
    }
    // A viewport capture is defined by the PAGE's layout viewport, never by whatever surface the
    // window happens to have when the screenshot is taken (issue #140).
    if (region === undefined && request?.fullPage !== true && params.clip === undefined) {
      const metrics = await withTimeout(handle.sendCommand('Page.getLayoutMetrics', {}, operationCommandOptions(timeoutMs, signal)), timeoutMs, signal, `browser: screenshot timed out after ${timeoutMs}ms`)
      const size = layoutSize(metrics as Record<string, unknown>)
      if (size !== undefined && size.viewportWidth > 0 && size.viewportHeight > 0) {
        viewport = { width: size.viewportWidth, height: size.viewportHeight }
        const zoom = layoutCssZoom(metrics as Record<string, unknown>)
        params.clip = { x: 0, y: 0, width: size.viewportWidth * zoom, height: size.viewportHeight * zoom, scale: 1 }
        params.fromSurface = true
        params.captureBeyondViewport = false
      }
    }
    const supportsJpeg = (handle as { supportsCdpJpeg?: boolean }).supportsCdpJpeg === true
    if (format === 'jpeg' && supportsJpeg) {
      params.format = 'jpeg'
      // CDP range is 0-100 and defaults to 80 when omitted.
      if (request?.quality !== undefined) params.quality = request.quality
    }
    // Downscaling on this path: CDP scales through `clip.scale`, and a clip only applies
    // to the region it names, so it has to cover the whole document. The page's own size
    // is read first; when that is unavailable the capture proceeds unscaled rather than
    // failing — an image the caller can shrink itself beats no image at all.
    let rendered: { width: number; height: number } | undefined
    if (region === undefined && (request?.maxWidth !== undefined || request?.maxHeight !== undefined)) {
      const metrics = await withTimeout(
        handle.sendCommand('Page.getLayoutMetrics', {}, operationCommandOptions(timeoutMs, signal)),
        timeoutMs,
        signal,
        `browser: screenshot timed out after ${timeoutMs}ms`,
      )
      const size = layoutSize(metrics)
      if (size !== undefined) {
        viewport = { width: size.viewportWidth, height: size.viewportHeight }
        const width = request.fullPage === true ? size.width : size.viewportWidth
        const height = request.fullPage === true ? size.height : size.viewportHeight
        // `maxWidth`/`maxHeight` bound the bitmap the caller receives, and Chromium writes
        // `width × clip.scale × device scale` pixels. The native capture path applies the same
        // caps after capturePage(), whose NativeImage is already in physical pixels, so CDP must
        // include the raster scale here or a DPR-2 viewport twice the cap is delivered and the
        // attachment guard rejects it.
        const raster = layoutDeviceScale(metrics as Record<string, unknown>)
        const bitmapWidth = width * raster
        const bitmapHeight = height * raster
        const byWidth = request.maxWidth !== undefined && bitmapWidth > 0 ? request.maxWidth / bitmapWidth : 1
        const byHeight = request.maxHeight !== undefined && bitmapHeight > 0 ? request.maxHeight / bitmapHeight : 1
        const scale = Math.min(1, byWidth, byHeight)
        // What the caller will actually receive. Recorded before the branch below, because the
        // size is worth reporting even when no scaling happened (scale 1).
        rendered = { width: Math.round(bitmapWidth * scale), height: Math.round(bitmapHeight * scale) }
        if (scale < 1) {
          const zoom = layoutCssZoom(metrics as Record<string, unknown>)
          params.clip = { x: 0, y: 0, width: width * zoom, height: height * zoom, scale }
          // The clip names the captured area, but a full-page capture still needs Chromium's
          // whole-document rendering pass; without it below-the-fold layers can be missing.
          if (request.fullPage !== true) delete params.captureBeyondViewport
        }
      }
    }
    // A region capture is a read: it must never present the conversation or
    // raise a window. Every other screenshot keeps the original call shape.
    const result = await withTimeout(
      region === undefined
        ? handle.sendCommand(CDP_PAGE_CAPTURE_SCREENSHOT, params, operationCommandOptions(timeoutMs, signal))
        : handle.sendCommand(CDP_PAGE_CAPTURE_SCREENSHOT, params, { present: false, ...operationCommandOptions(timeoutMs, signal) }),
      timeoutMs,
      signal,
      `browser: screenshot timed out after ${timeoutMs}ms`,
    )
    const data = result.data
    if (typeof data !== 'string') {
      throw new BrowserError('browser: screenshot returned no image data', 'BROWSER_SCREENSHOT_FAILED')
    }
    // The mime must name the format that was ACTUALLY requested (params.format), not PNG
    // unconditionally: a carrier that sets supportsCdpJpeg asks for `format: 'jpeg'`, so
    // hardcoding the PNG mime announced a JPEG body as a PNG — the data URL then carried a
    // mislabelled image, and a caller that decodes by mime wrote the wrong file.
    const mime = params.format === 'jpeg' ? 'image/jpeg' : 'image/png'
    return this.saveScreenshot(data, request?.savePath, mime, {
      ...(rendered ?? {}),
      ...viewport === undefined ? {} : { viewportWidth: viewport.width, viewportHeight: viewport.height },
    })
  }

  /**
   * Does a native capture describe the page's own layout viewport?
   *
   * Aspect ratio is the DPR-independent test: a correct capture keeps the viewport's shape whatever
   * the device scale factor is, while a capture of another surface (an off-screen window's tiny
   * backing store, a narrow panel view) does not. Absent metrics, the capture is trusted — this is a
   * repair for a wrong surface, not a second guess at a right one.
   */
  private async captureMatchesViewport(
    handle: { sendCommand(method: string, params: Record<string, unknown>, options?: { present?: boolean; deadline?: number }): Promise<unknown> },
    width: number | undefined,
    height: number | undefined,
  ): Promise<{ readonly matches: boolean; readonly viewport?: { readonly width: number; readonly height: number } }> {
    if (width === undefined || height === undefined || width <= 0 || height <= 0) return { matches: true }
    try {
      const size = layoutSize(await handle.sendCommand('Page.getLayoutMetrics', {}, { deadline: Date.now() + 5_000 }) as Record<string, unknown>)
      if (size === undefined || size.viewportWidth <= 0 || size.viewportHeight <= 0) return { matches: true }
      const captured = width / height
      const viewport = size.viewportWidth / size.viewportHeight
      return {
        matches: Math.abs(captured - viewport) / viewport <= 0.05,
        viewport: { width: size.viewportWidth, height: size.viewportHeight },
      }
    } catch { return { matches: true } }
  }

  /**
   * Build the data URL and optionally write the image to disk. The caller's
   * path goes through the SAME {@link admitSavePath} gate as a download — it
   * must be absolute, resolve inside `downloadDir`, and not be an existing
   * file — so a screenshot cannot be used to write to, or silently replace,
   * files anywhere the DSH process happens to have permission (issue #13).
   */
  private saveScreenshot(
    base64: string,
    savePath: string | undefined,
    mime: string,
    rendered?: { readonly width?: number; readonly height?: number; readonly viewportWidth?: number; readonly viewportHeight?: number },
  ): { dataUrl: string; path?: string; width?: number; height?: number; viewportWidth?: number; viewportHeight?: number } {
    if (savePath !== undefined) {
      // Admission failures propagate unchanged: they describe the caller's
      // path, not a disk problem.
      const target = this.admitSavePath(savePath, 'screenshot')
      try {
        writeFileNoReplace(target, Buffer.from(base64, 'base64'))
        return { dataUrl: `data:${mime};base64,${base64}`, path: target, ...rendered }
      } catch (error) {
        // Report the write problem but keep the capture usable.
        throw new BrowserError(`browser: screenshot save to "${target}" failed: ${String(error)}`, 'BROWSER_SCREENSHOT_SAVE_FAILED', { cause: error })
      }
    }
    return { dataUrl: `data:${mime};base64,${base64}`, ...rendered }
  }
}
