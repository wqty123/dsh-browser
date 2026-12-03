import { PATH_NAMES, INSTALL_LOCATIONS } from '../../assets/browser-products.mjs'
import { CARRIER_CALL_TIMEOUT_MS, cdpVersionUrl, CDP_DEFAULT_ATTACH_PORT, CDP_ATTACH_PROBE_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
import { readFileSync, rmSync, statSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { acquireProfileLease, type ProfileLease } from './profile-lease.ts'
import { claimEphemeralProfile } from './ephemeral-profile.ts'
import { watchForeground, type ForegroundEvent, type ForegroundWatch, type ForegroundWatcher } from './foreground-watch.ts'
import { BrowserProcessOwnership, type ProcessOwnershipOptions } from './process-ownership.ts'
import type { HeadlessMode } from './system-browser-types.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { CommandOptions, ElectronBrowserViewHost, ElectronViewHandle, QuietRevealOptions } from './provider.ts'
import type { CarrierPage } from '../browser/types.ts'
import { readTabHandle, resolveSessionHandle, resolveTabHandle, sessionWireId, tabWireId, type BrowserSessionWireId, type BrowserTabWireId } from '../browser/handles.ts'
import {
  CdpClient,
  CLOSE_GRACE_MS,
  defaultLauncher,
  diagnosticTail,
  EXIT_GRACE_MS,
  PORT_PROBE_MS,
  QUIET_FRONT_SLACK,
  QUIET_PARK,
  QUIET_PARK_GAP,
  QUIET_PARK_LEFT_TOLERANCE,
  QUIET_PARK_TOP_TOLERANCE,
  QUIET_REVEAL_INSET,
  isBlankUrl,
  isBrowserProduct,
  isInternalTargetUrl,
  resolveLaunchMode,
  windowGeometry,
  type BrowserLauncher,
  type DetectedBrowser,
  type QuietFront,
  type SystemBrowserLaunchDiagnostic,
  type WindowGeometry,
} from './system-browser-detection.ts'


export abstract class SystemBrowserLifecycle {
  /**
   * viewId -> the session that view rides, and the client that issued it.
   *
   * The client is part of the value on purpose. A session id means nothing to a browser other
   * than the one that handed it out, and this host replaces browsers routinely: the process
   * dies, or its debugging socket closes while the process lives on. Keeping only the id meant
   * the host could start a NEW browser successfully and then send every command to it carrying
   * a session the old one had issued — `Session with given id not found`, on every call, with a
   * browser that answers /json/version perfectly well and nothing the user can do short of
   * restarting DSH. Comparing identity catches it with no round trip; validating each cached
   * session against the browser would put one on every page command.
   */
  protected readonly views = new Map<string, { session: string; client: CdpClient }>()
  protected disposed = false
  /** Shared teardown barrier, so every dispose caller observes the same bounded close. */
  protected disposal: Promise<void> | undefined
  /**
   * The browser is started on FIRST USE, never on construction.
   *
   * A plugin that launches Chrome the moment its host loads is a plugin that takes
   * over the machine before anyone asked it to: simply starting DSH would spawn a
   * browser window. Registration must therefore be inert, and the process is only
   * spawned when a view is actually needed.
   */
  protected client: CdpClient | undefined
  /** Whether the running browser was launched headless, so its pages get a plain Chrome user agent. */
  /** The browser's user agent without the `HeadlessChrome` token, read once per connection. */
  protected plainUserAgent: Promise<string | undefined> | undefined
  /**
   * Set when a command went unanswered rather than being refused.
   *
   * A timeout says nothing about the connection: the page may simply be slow. It marks the
   * client for a cheap check before the next command trusts it, which keeps a slow page
   * from being mistaken for a dead browser while still catching one that has truly stopped
   * answering.
   */
  protected clientSuspect = false
  /** Whether the live CDP client belongs to a browser that already existed, rather than one this host launched. */
  protected attachedExistingBrowser = false
  protected child: ChildProcess | undefined
  protected launchParked = false
  protected profileLease: ProfileLease | undefined
  protected profileLeasing: Promise<ProfileLease> | undefined
  protected starting: Promise<CdpClient> | undefined
  protected lastLaunchError: string | undefined
  protected launchDiagnostic: SystemBrowserLaunchDiagnostic | undefined

  /**
   * Browsers that ignored a kill.
   *
   * They are no longer this host's child — a replacement has taken that slot — but they
   * are still running, still holding the profile, and still something release must try to
   * stop. Forgetting them is what allowed a launch this host could not undo.
   */
  protected readonly stubborn: ChildProcess[] = []
  protected readonly ownership: BrowserProcessOwnership
  protected readonly ownedClients = new WeakMap<CdpClient, ChildProcess>()
  protected readonly ownedChildren = new WeakSet<ChildProcess>()
  protected readonly createdTargets = new WeakMap<CdpClient, Map<string, BrowserTabWireId>>()
  protected readonly browser: DetectedBrowser
  protected readonly profileDir: string
  protected readonly extraArgs: readonly string[]
  protected readonly ephemeralDir?: string
  protected readonly launcher: BrowserLauncher
  protected readonly headlessMode: HeadlessMode
  protected readonly isQuiet: () => boolean
  protected readonly profileError?: string

  protected creating: Promise<void> = Promise.resolve()
  /** Windows quiet mode parked off-screen; a window quiet mode has revealed is not listed. */
  protected readonly quietParked = new Set<number>()
  /** Pages whose window was just parked, until their session checks the window is clear of every display. */
  protected readonly parkedTargets = new Map<string, number>()
  protected foreground: ForegroundWatch | undefined
  protected foregroundStarting = false
  protected foregroundFailed = false
  /** A takeover page hidden behind another tab, brought to the front once the person activates its revealed window. */
  protected quietFront: QuietFront | undefined
  /** Windows quiet mode parked and has since put on-screen. */
  protected readonly quietRevealed = new Set<number>()
  /** The real watcher exists on Windows only; tests replace it. */
  watchForeground: ForegroundWatcher = watchForeground
  /** Views whose session is being created right now, so a second caller waits for the first. */
  protected readonly sessionBuilding = new Map<string, Promise<string>>()

  /** Serialises page selection/creation and attachment for each browser connection. */
  protected readonly targetBuilds = new WeakMap<CdpClient, Promise<void>>()

  /** owner/session pairs that have already minted their first view. */
  protected readonly viewSessions = new Set<string>()

  /** Additional tabs in a session, which must never inherit a prepared browser page. */
  protected readonly freshTargetViews = new Set<string>()

  /** sessionId -> targetId, so a destroyed view can close the right page. */
  protected readonly sessions = new Map<string, string>()

  /** Prepared personal content targets inherited at attach time, keyed by CDP target id. */
  protected readonly preparedContentTargets = new Map<string, { readonly viewId: string; readonly url: string }>()

  get carrierName(): string { return this.browser.kind }

  protected abstract placeOpenedWindows(client: CdpClient): void
  protected abstract stopForeground(): void

  constructor(
    browser: DetectedBrowser,
    profileDir: string,
    extraArgs: readonly string[] = [],
    ephemeralDir?: string,
    launcher: BrowserLauncher = defaultLauncher,
    /**
     * Whether this launch should get a window. See {@link resolveLaunchMode} for how `auto` decides
     * and why a display-less host needs headless at all (issue #32).
     */
    headlessMode: HeadlessMode = 'auto',
    isQuiet: () => boolean = () => false,
    profileError?: string,
    ownership: ProcessOwnershipOptions = { managed: false },
  ) {
    this.browser = browser
    this.profileDir = profileDir
    this.extraArgs = extraArgs
    this.ephemeralDir = ephemeralDir
    this.launcher = launcher
    this.headlessMode = headlessMode
    this.isQuiet = isQuiet
    this.profileError = profileError
    this.ownership = new BrowserProcessOwnership(profileDir, ownership)
  }

  protected async stopChild(child: ChildProcess): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return true
    if (await this.ownership.terminate(child)) return true
    // Launcher shims are spawned as a shell and then exec the browser. The first capture can
    // legitimately see that transient image, so ownership is re-captured at the moment teardown
    // needs it rather than freezing the shell race into a permanent refusal.
    await this.ownership.capture(child)
    if (await this.ownership.terminate(child)) return true
    this.lastLaunchError = 'Cleanup refused: process ownership could not be verified; browser left running.'
    if (this.launchDiagnostic) this.launchDiagnostic.cleanup = 'ownership-unverified'
    return false
  }

  async prepare(): Promise<void> {
    try {
      await this.ensureClient()
    } catch (error) {
      const launch = this.connectionStatus().launch
      if (!(error instanceof Error) || launch === undefined) throw error
      throw Object.assign(new Error(`${error.message} Launch diagnostic: ${JSON.stringify(launch)}`, { cause: error }),
        'code' in error ? { code: error.code } : {})
    }
  }

  connectionStatus(): { connected: boolean; detail: string; launch?: SystemBrowserLaunchDiagnostic } {
    const connected = !this.disposed && this.client?.isAlive() === true && !this.clientSuspect
    return { connected, detail: connected ? 'Browser launched and connected over CDP.'
      : this.profileError ?? this.lastLaunchError ?? (this.disposed ? 'Browser carrier was released.'
        : this.starting ? 'Browser launch is in progress; no live CDP connection yet.'
          : this.client ? 'Browser CDP connection was lost or is awaiting verification.'
            : 'Browser has not launched; run a browser command to establish CDP. No live CDP connection.'),
      ...this.launchDiagnostic === undefined ? {} : { launch: {
        ...this.launchDiagnostic, devToolsActivePortPresent: existsSync(join(this.profileDir, 'DevToolsActivePort')),
      } },
    }
  }

  connectedView(id: string): boolean {
    const view = this.views.get(id), target = view === undefined ? undefined : this.sessions.get(view.session)
    return view !== undefined && target !== undefined && view.client === this.client && !view.client.headless
      && !view.client.destroyedTargets.has(target) && this.connectionStatus().connected
  }

  /**
   * Whether this view is live on the current connection but sits inside a headless browser, so there is
   * no window a person could be handed. Mirrors {@link connectedView}, which requires the opposite.
   *
   * Takeover has to tell these apart instead of falling back to the sidebar: a headless session that
   * silently produced a sidebar tab left the person acting on an unrelated page (issue #103).
   * @param id - the view to classify.
   * @returns true when the view is alive and headless.
   */
  headlessView(id: string): boolean {
    const view = this.views.get(id), target = view === undefined ? undefined : this.sessions.get(view.session)
    return view !== undefined && target !== undefined && view.client === this.client && view.client.headless
      && !view.client.destroyedTargets.has(target) && this.connectionStatus().connected
  }

  /** Which product this host would drive (for diagnostics). */
  get kind(): DetectedBrowser['kind'] {
    return this.browser.kind
  }

  /** Whether the browser has actually been started yet (diagnostics and tests). */
  get started(): boolean {
    return this.child !== undefined
  }

  /**
   * The CDP client, starting the browser on first use.
   * @returns the connected client.
   */
  /**
   * Whether a client that reports itself open is actually answering.
   *
   * An open socket proves nothing: a browser can hold the connection and never reply, and
   * that state must not be cached, or every later command waits out its own timeout. Asking
   * the browser something cheap is a fact; reading the failure text is a guess, and the
   * guess was wrong in both directions (it killed healthy browsers on a slow page, and it
   * mistook the browser's own free text for a verdict).
   *
   * This is only reached when the socket is open, so the common path costs nothing.
   * @param client - the client to question.
   * @returns true when it answered.
   */
  protected async probeClient(client: CdpClient): Promise<boolean> {
    try {
      // The command budget (30s) on purpose, not a shorter "probe" value, because of what the
      // answer is used for: a false verdict discards the client and replaces the browser,
      // which KILLS the window the human is looking at. A page that is merely slow must not
      // lose its browser, so this errs toward waiting. The price is that a truly wedged
      // browser takes the full budget to be declared dead — the tool call that triggered the
      // probe answers first, and its timeout is the error the caller sees. Trading a later
      // error for a window that is not destroyed is the right way round.
      await client.send('Browser.getVersion', {})
      return true
    } catch {
      // No answer within the budget, or the socket failed while asking: unusable either way.
      return false
    }
  }

  /**
   * Forget which browser issued what, after that browser is gone.
   *
   * The two maps must move together: `views` maps a view id to a session id and `sessions`
   * maps a session id to a target id, so clearing one alone leaves a mapping the next command
   * will act on. Every path that abandons a browser calls this rather than spelling the pair
   * out — four separate copies is how the third one came to be missing.
   */
  protected forgetBrowserState(): void {
    this.views.clear()
    this.sessions.clear()
    this.preparedContentTargets.clear()
    this.quietParked.clear()
    this.parkedTargets.clear()
    this.quietFront = undefined
    this.quietRevealed.clear()
    this.stopForeground()
  }

  protected async ensureClient(): Promise<CdpClient> {
    // A disposed host must never start a browser: doing so would spawn a process
    // nobody owns and nobody will kill.
    if (this.disposed) throw new Error('dsh-builtin-browser: this browser host was released')
    if (this.profileError !== undefined) throw new Error(this.profileError)
    // The exit listener clears this, but a socket can also die without the process doing so
    // (the browser closing its debugging endpoint, a dropped connection). Checking the
    // socket's own state costs nothing and turns a 30s hang into a restart.
    if (this.client !== undefined) {
      // A closed socket means the browser is gone; an OPEN socket proves nothing, because
      // a browser can hold the connection and never answer. Only probe when the socket is
      // closed or a previous command went unanswered without being refused — probing every
      // call would add a round trip to the common path for nothing.
      const current = this.client
      if (current.isAlive() && !this.clientSuspect) return current
      if (current.isAlive() && await this.probeClient(current)) {
        this.clientSuspect = false
        return current
      }
      current.close()
      this.client = undefined
      this.clientSuspect = false
      // Everything this client issued dies with it. `start()` clears these too, but only
      // inside its "kill the old child" branch — and the shape of this failure usually has no
      // child left to kill: the process already exited, its exit listener already set
      // `this.child` to undefined, so start() skips that branch and publishes a new browser
      // while the views still point at the dead one. That is the state that never recovers.
      this.forgetBrowserState()
    }
    // Concurrent first calls share one startup rather than racing two browsers.
    this.starting ??= this.start().then(client => {
      this.lastLaunchError = undefined
      return client
    }).catch(error => {
      this.lastLaunchError = error instanceof Error ? error.message : String(error)
      throw error
    }).finally(() => { this.starting = undefined })
    return await this.starting
  }

  /**
   * Take over a browser already serving this profile, instead of racing it.
   *
   * A previous DSH process leaves its browser running: the child handle died with that process, so
   * nothing here knows about it, and `start()`'s cleanup branch is skipped because it keys on
   * `this.child`. Launching then does something worse than fail — on Windows Chrome hands the
   * request to the instance already holding the profile and exits 0, and that exit is read as a
   * launch failure. The user is told to go kill the leftovers by hand, on every restart, which is
   * exactly what was reported.
   *
   * The launch loop deliberately refuses to trust a `<profile>/DevToolsActivePort` left by a
   * previous launch, and it is right to: a stale port number can be reused by something that is
   * not a browser at all. What makes adoption safe HERE is that this runs BEFORE launching, on a
   * file that lives inside this plugin's own profile directory — only a browser started with this
   * `--user-data-dir` writes it — and the endpoint is then asked to identify itself.
   * @param _why - a short phrase for the log, naming which attempt this is.
   * @returns a connected client for the running browser, or undefined when there is none.
   */
  protected async adoptRunningBrowser(_why: string, explicitPort?: number, deadline = Date.now() + CARRIER_CALL_TIMEOUT_MS): Promise<CdpClient | undefined> {
    const portFile = join(this.profileDir, 'DevToolsActivePort')
    let port: number
    if (typeof explicitPort === 'number' && explicitPort > 0) {
      port = explicitPort
    } else try {
      if (!existsSync(portFile)) return undefined
      const value = Number(readFileSync(portFile, 'utf8').split('\n')[0]?.trim() ?? '')
      if (!Number.isInteger(value) || value <= 0) return undefined
      port = value
    } catch {
      return undefined
    }
    let client: CdpClient | undefined
    let identified = false
    try {
      const version = await (await fetch(cdpVersionUrl(port), {
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      })).json() as { webSocketDebuggerUrl?: string; Browser?: string }
      if (typeof version.webSocketDebuggerUrl !== 'string') return undefined
      // The port number alone proves nothing — it can be reused once the browser that owned it
      // exits. The endpoint's own answer is the evidence, and it has to name a browser.
      if (!isBrowserProduct(version.Browser)) return undefined
      identified = true
      client = new CdpClient(version.webSocketDebuggerUrl)
      await client.whenReady(deadline)
      // Asked through the protocol too, so a websocket that merely accepts connections is not
      // mistaken for a browser that answers.
      const info = await client.send('Browser.getVersion', {}, undefined, Math.max(1, deadline - Date.now())) as { product?: string }
      if (!isBrowserProduct(info?.product) || info.product !== version.Browser) throw new Error('browser did not acknowledge its identity')
      client.headless = /^HeadlessChrome\//u.test(info.product ?? '')
      if (this.disposed) { client.close(); return undefined }
      await client.send('Target.setDiscoverTargets', { discover: true }, undefined, Math.max(1, deadline - Date.now()))
      if (this.disposed || Date.now() >= deadline) { client.close(); return undefined }
      this.launchParked = false
      this.client = client
      this.attachedExistingBrowser = true
      this.placeOpenedWindows(client)
      this.plainUserAgent = undefined
      return client
    } catch (error) {
      client?.close()
      if (identified) throw error
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new Error('browser did not acknowledge its discovery endpoint before the launch deadline', { cause: error })
      }
      // No endpoint, nothing listening, or not a browser: all of them mean "launch one".
      return undefined
    }
  }

  /**
   * Launch the browser with a protected profile and connect over CDP.
   *
   * `--remote-debugging-port=0` plus the `DevToolsActivePort` file is the only
   * reliable way to learn the port: a fixed port collides with whatever else the
   * machine is running, and parsing stderr is fragile across versions.
   * @returns the connected client.
   */
  protected async start(): Promise<CdpClient> {
    const deadline = Date.now() + CARRIER_CALL_TIMEOUT_MS
    // Claim only when a browser is actually needed: carrier selection is inert, so creating this
    // directory at startup would leave one behind for every CLI run that never opens a page.
    if (this.ephemeralDir !== undefined) claimEphemeralProfile(this.ephemeralDir)
    if (this.profileLease === undefined) {
      const lease = await (this.profileLeasing ??= acquireProfileLease(this.profileDir).finally(() => { this.profileLeasing = undefined }))
      if (this.disposed) { await lease.release(); throw new Error('dsh-builtin-browser: the browser host was disposed while launching') }
      this.profileLease = lease
    }
    // Before spawning anything: is a browser for THIS profile already running? A DSH restart
    // leaves one behind, and launching into it is the failure reported as "exited immediately
    // after launch (exit code 0)" that required killing seven processes by hand.
    // A browser the human started with an explicit debugging port. Port 0 makes Chromium write the chosen
    // port into the profile, which the probe below already finds; an explicit port leaves no file, so this
    // is the only way to reach it. Attaching means driving the window they already have open.
    const explicitPort = Number(process.env.DSH_BROWSER_ATTACH_PORT ?? '')
    const attached = Number.isSafeInteger(explicitPort) && explicitPort > 0
      ? await this.adoptRunningBrowser('explicit attach port', explicitPort, deadline) : undefined
    if (attached !== undefined) {
      ;(globalThis as unknown as Record<string, unknown>).__dshBrowserCarrier = 'attached'
      return attached
    }
    const adopted = await this.adoptRunningBrowser('before launch', undefined, deadline)
    if (adopted !== undefined) return adopted
    // Whether a window exists is decided by `browser.headless` ALONE (plus the operator's
    // DSH_BROWSER_HEADLESS override inside resolveLaunchMode). `ui.quiet` must not force
    // headless: it describes how the agent presents its work — no activation, no raising,
    // background targets — not whether the human is allowed to see a browser at all.
    // Overriding the setting here made an explicit `headless: windowed`/`headed` invisible on
    // Chrome/Edge, so the human could not take over a login or a challenge, and an already
    // headless process cannot become visible by toggling quiet later. Quiet still governs
    // presentView() and createTarget() below, which is where activation belongs.
    const launch = resolveLaunchMode(this.headlessMode)
    const args = [
      '--remote-debugging-port=0',
      `--user-data-dir=${this.profileDir}`,
      // Behave like a fresh, unattended browser: no first-run UI, no default-browser
      // prompt, no restore bubble, and no "Chrome is being controlled" infobar.
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      // The remote-debugging port this plugin drives makes Chrome set `navigator.webdriver` on every
      // page, windowed or not, which bot walls read as "a script, not a person" — even while the
      // person is the one browsing. Chrome's own switch turns that marker off; nothing else changes.
      '--disable-blink-features=AutomationControlled',
      // Quiet mode parks its first window off-screen; without these Windows occlusion tracking marks
      // it hidden, pausing rAF, clamping timers and stalling screenshots. Passed always: quiet is a live setting.
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      // Headless only where there is nothing to draw on. `--headless=new` rather than the legacy
      // flag: the new mode behaves like a windowed browser, which matters because every command
      // here was written and measured against one — including CDP input, which Chromium silently
      // drops for a view it believes has no display surface. `--disable-gpu` and
      // `--disable-dev-shm-usage` are what make that mode usable on a server: no GPU, and a
      // /dev/shm far smaller than a desktop. See resolveLaunchMode for why this is conditional.
      ...launch.headless ? ['--headless=new', '--disable-gpu', '--disable-dev-shm-usage'] : [],
      ...this.extraArgs,
      // NOT `about:blank`. Every page this plugin drives is created by `Target.createTarget` when a
      // session first needs one (`buildSession`, which adopts a blank if the browser opened one and
      // creates one otherwise), so a startup page is a tab nobody asked for and nobody closes: the
      // tab strip showed `about:blank` next to the real page while `dsh_browser_list_tabs` reported
      // only the real one. Reported as issue #33, banner and all.
      //
      // `--no-startup-window` keeps the browser alive with no window and no initial page; measured
      // by the reporter on Chrome 156 as writing DevToolsActivePort in 599 ms, answering
      // `/json/version`, listing two extension targets and no page, and then creating windows
      // normally through `Target.createTarget`.
      '--no-startup-window',
    ]
    // Chromium shows a new window at its default spot and only then applies Target.createTarget's
    // left/top, so a quiet first window flashed on-screen; the launch position is applied before show.
    this.launchParked = !launch.headless && this.isQuiet()
    if (this.launchParked) args.push(`--window-position=${QUIET_PARK.left},${QUIET_PARK.top}`, `--window-size=${QUIET_PARK.width},${QUIET_PARK.height}`)
    if (launch.headless) {
      process.stderr.write(`[dsh-browser] launching headless (${launch.why}); `
        + 'the browser has no window but every tool works the same\n')
    }
    // A browser from a previous attempt may still be running with this same
    // --user-data-dir. On Windows the new one would merely hand off to it and exit, and that
    // exit would then be treated as the launch failing.
    if (this.child !== undefined) {
      const dying = this.child
      if (!await this.stopChild(dying)) throw new Error(this.lastLaunchError)
      this.child = undefined

      // Whatever the old browser issued is worthless now, and its exit listener cannot clean
      // up after itself: this.child is reassigned below, so the old child's exit event returns
      // early and the session ids it handed out would be reused against a browser that never
      // heard of them — the "Session with given id not found" loop, which never clears.
      this.client?.close()
      this.client = undefined
      this.forgetBrowserState()

      // Wait for it to actually die. kill() only sends the signal: on Windows it is
      // TerminateProcess, which is asynchronous, and the browser may still hold this profile's
      // singleton lock for a while. Spawning immediately meant the replacement saw an existing
      // instance, handed its command line over and exited — and that exit was then reported as
      // "check that the path is a runnable browser", blaming the user's install for a race this
      // code created. Bounded, because a process that refuses to die must not hang the call.
      await new Promise<void>(resolve => {
        if (dying.exitCode !== null || dying.signalCode !== null) { resolve(); return }
        const done = (): void => { clearTimeout(timer); resolve() }
        const timer = setTimeout(done, EXIT_GRACE_MS)
        dying.once('exit', done)
        // It did not exit in time. Dropping the reference here was how this host could
        // launch a browser it could never kill again: dispose() only knows about this.child,
        // and this process still holds the profile's singleton lock. Remember it so release
        // still reaches it.
        if (dying.exitCode === null && dying.signalCode === null) this.stubborn.push(dying)
        dying.once('exit', () => {
          const at2 = this.stubborn.indexOf(dying)
          if (at2 !== -1) this.stubborn.splice(at2, 1)
        })
      })
      if (dying.exitCode === null && dying.signalCode === null) throw new Error('dsh-builtin-browser: the previous browser still holds this profile; refusing another launch')
    }
    // The port file is deliberately NOT deleted here, and that is a reversal.
    //
    // It used to be removed so the launch loop below could not read a previous browser's port. But
    // the loop judges freshness against a snapshot taken below, so the deletion never protected it
    // — while it DID destroy the only record of a browser that may still be running for this
    // profile. That record is what `adoptRunningBrowser` needs when the launch comes back as a
    // hand-off: the browser was alive the whole time, and without the file there is no way to find
    // it again.
    const portFile = join(this.profileDir, 'DevToolsActivePort')
    /**
     * What the port file was like BEFORE this launch, so "fresh" is judged against a snapshot
     * rather than against a clock.
     *
     * The test used to be `mtimeMs < spawnedAt` — a filesystem timestamp compared to `Date.now()`.
     * Those are different clocks with different resolutions, and CI is where it showed: a file the
     * fake browser had just written was rejected as stale, so the loop waited out its full 30s
     * against a browser that was already listening, because the file's mtime had rounded down
     * below the spawn time. That is not a test-only problem: on any filesystem whose mtime
     * resolution is coarser than a millisecond, the plugin would fail to see the browser it had
     * just launched, and report a CDP timeout for a browser that was up the whole time.
     *
     * `undefined` means there was no file, so any file that appears afterwards is fresh. When one
     * existed, a later mtime OR different contents makes the new one fresh. Byte-identical contents
     * with an unchanged mtime is the PREVIOUS browser's port, and adopting it is what this whole
     * check exists to prevent: it may name a port that now belongs to something else entirely.
     */
    const portFileBefore = ((): { mtimeMs: number; contents: string } | undefined => {
      try {
        return { mtimeMs: statSync(portFile).mtimeMs, contents: readFileSync(portFile, 'utf8') }
      } catch {
        return undefined
      }
    })()
    let child: ReturnType<typeof spawn>
    if (this.disposed || Date.now() >= deadline) throw new Error('dsh-builtin-browser: launch was cancelled or its deadline expired')
    const launchDiagnostic: SystemBrowserLaunchDiagnostic = {
      stderrTail: '', exitCode: null, signal: null, devToolsActivePortPresent: existsSync(portFile),
    }
    this.launchDiagnostic = launchDiagnostic
    try {
      child = this.launcher(this.browser.path, args)
    } catch (error) {
      // spawn throws synchronously for some targets (a .cmd on Windows, a path that cannot
      // be executed). Without this the exception escaped start() and skipped every
      // diagnostic below it.
      throw new Error(`dsh-builtin-browser: could not launch ${this.browser.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.child = child
    launchDiagnostic.exitCode = child.exitCode
    launchDiagnostic.signal = child.signalCode
    child.on('exit', (code, signal) => {
      launchDiagnostic.exitCode = code ?? child.exitCode
      launchDiagnostic.signal = signal ?? child.signalCode
    })
    /**
     * A launch that fails (ENOENT, no permission, a broken binary) is reported by an
     * asynchronous 'error' event on the child, NOT by a throw here and NOT by exitCode.
     * Without this listener Node treats it as unhandled and takes the whole host process
     * down — one bad browser path would kill DSH, not just fail a tool call.
     */
    let launchError: Error | undefined
    let diagnostic = ''
    child.stderr?.on('data', chunk => {
      diagnostic = (diagnostic + String(chunk)).slice(-4096)
      launchDiagnostic.stderrTail = diagnosticTail(diagnostic)
      if (/remote debugging requires a non-default data directory/iu.test(diagnostic)) {
        launchError = new Error('The browser refused remote debugging on its default user profile. A live CDP connection is required; no alternative profile was substituted.')
      }
    })
    child.on('error', error => {
      launchError = error
      launchDiagnostic.exitCode = child.exitCode
      launchDiagnostic.signal = child.signalCode
    })
    // A browser that exits later is as unusable as one that never started, and the failure
    // has to reach the NEXT call rather than being swallowed: clearing the client here is
    // what makes ensureClient() start a fresh browser instead of returning a socket to a
    // dead process and letting every command time out.
    child.on('exit', () => {
      if (this.child !== child) return
      this.client?.close()
      this.client = undefined
      this.child = undefined
      this.lastLaunchError = 'Browser exited; the CDP connection is no longer live.'
      // The pages this client opened belong to the process that just died; keeping their
      // session ids means every later command is sent to a browser that never issued them.
      // Clearing these is what makes the restart usable rather than merely alive.
      this.forgetBrowserState()
    })
    await this.ownership.capture(child)
    /**
     * The port this launch wrote, or undefined while it has not written one yet.
     *
     * A file left by the PREVIOUS browser is not evidence about this one. Its contents name a port
     * that may now belong to something else entirely — another Chromium, a `node --inspect` — and
     * connecting there publishes a client this host does not own and dispose() can never kill.
     * Only a file that CHANGED across this launch counts, which is what `portFileBefore` records.
     */
    const freshPort = (): number | undefined => {
      try {
        if (!existsSync(portFile)) return undefined
        const after = statSync(portFile)
        const contents = readFileSync(portFile, 'utf8')
        // Unchanged since before the launch: this is the previous browser's file, whatever its
        // mtime says. Comparing against the snapshot rather than a wall-clock instant is what
        // keeps this correct on a filesystem whose timestamps are coarser than a millisecond.
        if (portFileBefore !== undefined
          && after.mtimeMs <= portFileBefore.mtimeMs
          && contents === portFileBefore.contents && child.exitCode !== 0) return undefined
        const value = Number(contents.split('\n')[0]?.trim() ?? '')
        return Number.isInteger(value) && value > 0 ? value : undefined
      } catch {
        return undefined
      }
    }
    /**
     * Why the loop stopped, so the failure can say what actually happened. Reporting
     * every ending as "did not expose CDP within 30s" was wrong three ways: the cause,
     * the words, and the elapsed time — a browser that cannot be launched says so in
     * half a second, and the caller then looks for a CDP problem that does not exist.
     */
    let stopped: 'released' | 'timeout' | 'exited' | 'launch-failed' = 'timeout'
    for (;;) {
      // Released while we were starting: stop here rather than keep polling for a
      // browser that dispose() has already killed, which would leave a connection
      // to a dead process behind. The child is killed here too — dispose() may have
      // run before this child was recorded, leaving nobody else to do it.
      if (this.disposed) { await this.stopChild(child); if (this.child === child) this.child = undefined; stopped = 'released'; break }
      if (launchError !== undefined) { if (this.child === child) this.child = undefined; stopped = 'launch-failed'; break }
      if (Date.now() > deadline) { await this.stopChild(child); stopped = 'timeout'; break }
      // signalCode too: a browser killed by a signal never sets exitCode, so checking exitCode
      // alone made a killed browser look alive and the launch run out its full 30s deadline
      // before reporting "did not expose CDP" — a timeout for something that died at once.
      // The sibling check on the release path already looked at both.
      if (child.signalCode !== null || (child.exitCode !== null && child.exitCode !== 0)) { if (this.child === child) this.child = undefined; stopped = 'exited'; break }
      // Only a port THIS launch wrote: reading whatever file happened to be there is how a
          // restart could adopt the previous browser, or any process now holding that port.
          const port = freshPort()
          if (port !== undefined) {
        try {
            const version = await (await fetch(cdpVersionUrl(port), {
              // Bounded: an unanswered loopback request would otherwise park inside this
              // iteration for the rest of the budget, and the deadline above is only re-checked
              // between iterations. Deliberately no larger than the 250 ms sleep — see
              // PORT_PROBE_MS.
              signal: AbortSignal.timeout(Math.max(1, Math.min(PORT_PROBE_MS, deadline - Date.now()))),
            })).json() as { webSocketDebuggerUrl?: string; Browser?: string }
            if (typeof version.webSocketDebuggerUrl === 'string') {
              const client = new CdpClient(version.webSocketDebuggerUrl)
              // `whenReady` has its own 30 s ceiling, and it is reached only after the port
              // answered above — so the browser is listening and this is a handshake, not a
              // discovery. A handshake that outlives the launch is reported as the timeout it
              // is, by the same deadline that governs everything else here.
              try {
                await client.whenReady(deadline)
                const info = await client.send('Browser.getVersion', {}, undefined, Math.max(1, deadline - Date.now())) as { product?: string }
                if (typeof info.product !== 'string' || info.product === '' || info.product !== version.Browser) throw Object.assign(new Error('browser did not acknowledge its identity'), { code: 'BROWSER_LAUNCH_UNACKNOWLEDGED' })
                await client.send('Target.setDiscoverTargets', { discover: true }, undefined, Math.max(1, deadline - Date.now()))
              } catch (error) { client.close(); throw error }
              // Still wanted? A dispose() during the handshake has already killed the
              // process, so publishing the client would leave a dangling connection.
              if (this.disposed || Date.now() >= deadline) { client.close(); break }
              if (!await this.ownership.verify(child)) await this.ownership.capture(child)
              if (await this.ownership.verify(child)) {
                try {
                  const processes = await client.send('SystemInfo.getProcessInfo', {}, undefined, 1000) as { processInfo?: { type: string; id: number }[] }
                  if (processes.processInfo?.some(entry => entry.type === 'browser' && entry.id === child.pid)
                    && await this.ownership.verify(child)) {
                    this.ownedClients.set(client, child)
                    this.ownedChildren.add(child)
                  }
                } catch { /* An unidentified endpoint is borrowed, never owned. */ }
              }
              if (this.disposed) { client.close(); break }
              client.headless = launch.headless
              this.client = client
              this.attachedExistingBrowser = false
              this.placeOpenedWindows(client)
              this.plainUserAgent = undefined
              return client
            }
        } catch (error) {
          if ((error as { code?: string })?.code === 'BROWSER_LAUNCH_UNACKNOWLEDGED') throw error
          // The file can exist a moment before the port answers; poll again.
        }
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    // Each ending gets its own message. The old single message blamed a CDP timeout for
    // all of them, which sent the reader looking for a port problem when the browser had
    // simply failed to launch.
    const target = `${this.browser.kind} (${this.browser.path})`
    if (stopped === 'launch-failed') {
      throw new Error(`dsh-builtin-browser: could not launch ${target}: ${launchError?.message ?? 'unknown error'}`)
    }
    if (stopped === 'exited') {
      // Only exit code 0 is the hand-off story. A non-zero code or a signal means the browser
      // died on its own — a crash, a missing library, a sandbox refusal — and asserting the
      // profile story for those sent people looking for a leftover process that was not there,
      // which is the same mistake this message was written to correct, pointing the other way.
      const code = child.exitCode
      const signal = child.signalCode
      throw new Error(
          `dsh-builtin-browser: ${target} exited immediately after launch `
            + `(${signal !== null ? `killed by ${signal}` : `exit code ${String(code)}`}), so it did not `
            + 'hand the request anywhere — the browser failed to start rather than deferring to another '
            + 'instance. Check that it can run at all: run it by hand, and look for a crash or a missing '
            + 'dependency rather than a leftover process.',
      )
    }
    if (stopped === 'released') {
      throw new Error(`dsh-builtin-browser: ${target} was released while it was starting`)
    }
    throw new Error(`dsh-builtin-browser: ${target} did not expose CDP within 30s. `
      + (child.exitCode === 0 && !existsSync(portFile)
        ? 'The launcher exited successfully without DevToolsActivePort; it may have handed off to an already-running browser without debugging enabled. '
        : 'The selected profile did not provide a live debugging endpoint. ')
      + 'No alternative browser profile was substituted.')
  }

  /**
   * Whether this host can back views.
   *
   * True while the host is usable — including before the browser has been started,
   * since the first command is what starts it. Reporting "unavailable" here would
   * make the plugin fall back for no reason.
   */
  available(): boolean {
    return !this.disposed
  }
}
