/**
 * Vocabulary for the browser capability seam (`ctx.browser`). One seam owns
 * provider registration, session lifecycle, cancellation, errors, and product
 * configuration; providers differ only in what backs a session (an Electron
 * `WebContentsView` in the desktop shell, a headless Chromium relay for
 * remote deployments, and so on).
 * @module dsh-browser/browser/types
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/**
 * Stable identity of one browser session, resolved by the Host through a
 * Typert `LookupMap` to the live session object (the same mechanism
 * `Agent → agentId` uses). The id is opaque to the wire; only the provider
 * and its host binding can interpret it.
 */
export type BrowserSessionId = import('./handles.ts').BrowserSessionWireId

/**
 * What one browser-capable backend is asked to do. Navigation is the minimal
 * operation every provider shares; the seam deliberately keeps the request
 * minimal so a provider swap never changes how the model asks.
 */

export interface BrowserNavigateRequest {
  /** The URL to open. Admission (HTTP(S) only) is provider-owned; the seam does not police credentials or private/localhost targets — a shared real browser legitimately reaches local dev servers. */
  readonly url: string
}

/** Click at viewport coordinates, in the session's own viewport-relative CSS pixel space — the same space the human interacts with, so a real view and a relay agree without scaling. */
export interface BrowserClickRequest {
  /** Viewport-relative x in CSS pixels. */
  readonly x: number
  /** Viewport-relative y in CSS pixels. */
  readonly y: number
}

/**
 * A run of coordinate clicks in one call.
 *
 * Each point is clicked in order with the same real CDP sequence the single click uses. Between
 * points the call waits `intervalMs`, because a canvas that receives two presses inside one frame
 * treats them as a double click — or drops the second entirely, which looks like a silently wrong
 * board rather than an error.
 */
export interface BrowserClickSequenceRequest {
  /** Points to click, in order, in viewport CSS pixels. */
  readonly points: readonly { readonly x: number; readonly y: number }[]
  /** Milliseconds to wait between points; defaults to 40. */
  readonly intervalMs?: number
}

/** Result of a click run: how many landed, and where it stopped if it did not finish. */
export interface BrowserClickSequenceResult {
  /** Points that were clicked successfully. */
  readonly clicked: number
  /** Index of the point that failed, when one did. */
  readonly failedAt?: number
  /** Why that point failed. */
  readonly error?: string
}

/** Type text into the focused element. */
export interface BrowserTypeRequest {
  /** The text to insert. */
  readonly text: string
  /** Optional element to focus before inserting. */
  readonly target?: BrowserElementTarget
  /** Dispatch key events for every character instead of bulk-inserting the prefix. */
  readonly keyEvents?: boolean
}

/** Scroll the page: by pixel deltas, to an element, or to top/bottom. */
export interface BrowserScrollRequest {
  /** Horizontal delta in CSS pixels. */
  readonly deltaX?: number
  /** Vertical delta in CSS pixels. */
  readonly deltaY?: number
  /** Scroll the given selector's element into view (top document; same-origin iframes reachable via execute). */
  readonly selector?: string
  /** Scroll to the top of the page. */
  readonly toTop?: boolean
  /** Scroll to the bottom of the page. */
  readonly toBottom?: boolean
}

/** Press one named key (Enter, Tab, arrows, …). */
export interface BrowserKeyRequest {
  /** Key name from the supported set (see the dsh_browser_key tool). */
  readonly key: string
}

/**
 * How to find one element for a targeted interaction (form controls, clicks,
 * typing). `text` matches visible text or an accessible label — exact
 * first, then contains, deepest element preferred. Several visible logical
 * matches are ambiguous and refused unless `index` explicitly chooses one.
 */
export interface BrowserElementTarget {
  /** Locator kind. */
  readonly by: 'css' | 'text' | 'xpath'
  /** The CSS selector / visible text / XPath expression. */
  readonly value: string
  /** 0-based index of the match to use. CSS/XPath default to 0; text needs it when ambiguous. */
  readonly index?: number
  /** Internal observation citation: index of the document/shadow root captured with the selector. */
  readonly rootIndex?: number
  /** Internal CDP frame target containing this element, when it crosses an OOPIF boundary. */
  readonly frameTargetId?: string
  /** Internal CDP frame id for diagnostics/staleness evidence. */
  readonly frameId?: string
  /** Internal exact frame origin for evidence; never used as an authorization boundary. */
  readonly frameOrigin?: string
  /** Internal CDP backend node id for closed-shadow nodes that JavaScript cannot resolve. */
  readonly backendNodeId?: number
  /** Internal marker for a node collected inside a closed shadow root. */
  readonly closedShadow?: boolean
}

/** Set the value of one input/textarea/select/contenteditable. */
export interface BrowserSetValueRequest {
  /** The element to set (css/text/xpath). */
  readonly target: BrowserElementTarget
  /** The value to set (string, number, or boolean). */
  readonly value: string | number | boolean
  /** Element-lookup budget in ms. Default 5000. */
  readonly timeoutMs?: number
  /** Submit the containing form after replacing the value. */
  readonly submit?: boolean; readonly append?: boolean
}

/** Result of a single setValue. */
export interface BrowserSetValueResult {
  /** How the value was applied: input | textarea | select | contenteditable. */
  readonly method: string
  /** The value as applied; password inputs return a hidden marker instead of plaintext. */
  readonly value: string
  /** True when the target is a password input. */
  readonly sensitive?: boolean
  /** Whether the value read back after input/change matched the requested value; passwords compare length only. */
  readonly readbackVerified?: boolean
  /** The input type or control kind that was read back, when known. */
  readonly inputType?: string
  /** Whether a requested form submission happened. */
  readonly submitted?: boolean
  /** Why a non-sensitive readback mismatched: filtered_or_truncated | reordered | mismatch. */
  readonly readbackMismatch?: string
}

/** Result of inserting text. */
export interface BrowserTypeResult {
  /** True when the focused target is a password input. */
  readonly sensitive?: boolean
  /** Whether bounded readback evidence matched the typed text. Omitted when the field shape cannot be read. */
  readonly readbackVerified?: boolean
  /** Read-back editable value when it is safe to expose; password values are never returned. */
  readonly actualValue?: string
  /** Why a non-sensitive readback mismatched: filtered_or_truncated | reordered | mismatch. */
  readonly readbackMismatch?: string
}

/** Check/uncheck one checkbox or radio. */
export interface BrowserCheckRequest {
  /** The element to toggle (css/text/xpath). */
  readonly target: BrowserElementTarget
  /** Desired state. Default true (check). */
  readonly checked?: boolean
  /** Element-lookup budget in ms. Default 5000. */
  readonly timeoutMs?: number
}

/** Select one option of a `<select>`, by value, visible text, or index. */
export interface BrowserSelectRequest {
  /** The `<select>` element (css/text/xpath). */
  readonly target: BrowserElementTarget
  /** Match the option by its value attribute. */
  readonly optionValue?: string
  /** Match the option by its visible text. */
  readonly optionText?: string
  /** Match the option by its 0-based index. */
  readonly optionIndex?: number
  /** Element-lookup budget in ms. Default 5000. */
  readonly timeoutMs?: number
}

/** Result of a single select. */
export interface BrowserSelectResult {
  /** The selected option's value attribute. */
  readonly value: string
  /** The selected option's visible text. */
  readonly text: string
}


/** Result of clearing one control. */
export interface BrowserClearResult {
  /** Whether the clear operation completed. */
  readonly cleared: boolean
  /** The control kind used for the clear. */
  readonly method?: string
  /** Whether post-clear readback matched the expected empty/unchecked state. */
  readonly readbackVerified?: boolean
  /** Read-back empty value or boolean state when safe to expose. */
  readonly actualValue?: string
  /** The input type or control kind that was read back, when known. */
  readonly inputType?: string
}

/** Clear one input/textarea/contenteditable (or uncheck a checkbox/radio). */
export interface BrowserClearRequest {
  /** The element to clear (css/text/xpath). */
  readonly target: BrowserElementTarget
  /** Element-lookup budget in ms. Default 5000. */
  readonly timeoutMs?: number
}

/** Read one element's current value (for verification). */
export interface BrowserGetValueRequest {
  /** The element to read (css/text/xpath). */
  readonly target: BrowserElementTarget
  /** Element-lookup budget in ms. Default 5000. */
  readonly timeoutMs?: number
}

/** Result of a getValue. */
export interface BrowserGetValueResult {
  /** The element's value; null when the element has none (e.g. a checkbox). */
  readonly value: string | null
  /** For checkbox/radio: the checked state. */
  readonly checked?: boolean
  /** For `<select>`: the selected option's visible text. */
  readonly selectedText?: string
}

/** One field of a scrape: a name plus a selector (optionally `selector@attr`). */
export interface BrowserScrapeField {
  /** Output key. */
  readonly name: string
  /**
   * CSS selector relative to each item; append `@attr` to take an attribute
   * instead of text (`a@href` returns an absolute URL for links).
   */
  readonly selector: string
}

/** Extract structured data from repeated DOM items (static, CSP-safe). */
export interface BrowserScrapeRequest {
  /** Required: CSS selector of each result container (e.g. `div.card`). */
  readonly item: string
  /** Field map: name -> selector[@attr]. */
  readonly fields: readonly BrowserScrapeField[]
  /** Wait budget for the item selector to appear. Default 5000. */
  readonly timeoutMs?: number
  /** Number of matching containers to skip before extracting. Default 0. */
  readonly offset?: number
  /** Maximum containers to extract in this call. Default all remaining, capped at 500. */
  readonly limit?: number
}

/** Structured extraction result. */
export interface BrowserScrapeResult {
  /** Number of items extracted in this window. */
  readonly count: number
  /** Number of item containers that matched before offset/limit. */
  readonly total?: number
  /** One object per item; missing fields are null. */
  readonly items: readonly Record<string, string | null>[]
}

/** One field of a batch form fill. Match by selector, or by name/label/placeholder. */
export interface BrowserFillField {
  /** CSS selector; when present, candidates are scoped to it. */
  readonly selector?: string
  /** Match by the field's `name` attribute. */
  readonly name?: string
  /** Match by associated `<label>` text or `aria-label`. */
  readonly label?: string
  /** Match by `placeholder` text. */
  readonly placeholder?: string
  /** Field kind; defaults to text. */
  readonly kind?: 'text' | 'textarea' | 'checkbox' | 'radio' | 'select'
  /** Internal observation citation: deep-DOM root index that owns selector/name evidence. */
  readonly rootIndex?: number
  /** Internal observation citation: 0-based occurrence among equivalent matches in that root. */
  readonly index?: number
  /** Value to set: string, number, or boolean (checkbox/radio). For a
   *  multi-select or radio group, the option value (or visible text). */
  readonly value: string | number | boolean
}

/** Batch form fill: set several fields, optionally submitting the form. */
export interface BrowserFillRequest {
  /** The fields to fill, in order. */
  readonly fields: readonly BrowserFillField[]
  /** Submit the containing form after filling. Default false. */
  readonly submit?: boolean
  /** Per-field evaluation budget in ms. Default 30000. */
  readonly timeoutMs?: number
}

/** One field's outcome in a batch fill. */
export interface BrowserFillFieldResult {
  readonly ok: boolean
  /** The field description matched (selector/name/label/placeholder). */
  readonly target: string
  /** How the value was applied: input | textarea | select | checkbox | radio | contenteditable. */
  readonly method?: string
  /** Error text when the field could not be filled. */
  readonly error?: string
  /** Stable error class when one is known, such as invalid_typed_value/not_enabled/not_editable. */
  readonly errorClass?: string
  /** Whether post-input readback matched the requested value; passwords compare length only. */
  readonly readbackVerified?: boolean
  /** Read-back value or boolean state when safe to expose; password values are omitted. */
  readonly actualValue?: string
  /** The input type or control kind that was read back, when known. */
  readonly inputType?: string
  /** Why a non-sensitive readback mismatched: filtered_or_truncated | reordered | mismatch. */
  readonly readbackMismatch?: string
}

/** Outcome of a batch form fill. */
export interface BrowserFillResult {
  /** Per-field outcomes, in request order. */
  readonly fields: readonly BrowserFillFieldResult[]
  /** Whether the containing form was submitted. */
  readonly submitted: boolean
}

/** Wait request: poll until text/URL/selector/time conditions are met. */
export interface BrowserWaitRequest {
  /** Maximum wait in ms. Default 30000. */
  readonly timeoutMs?: number
  /**
   * Optional URL the top document must show (exact or prefix match). Pass the
   * URL you navigated to — this distinguishes the NEW document from the old
   * one still on screen while navigation is in flight.
   */
  readonly url?: string
  /** Optional CSS selector that must exist (top document or same-origin frames). */
  readonly selector?: string
  /** Optional visible text that must appear. */
  readonly text?: string
  /** Optional visible text that must disappear. When `text` is also present, either text outcome completes the text condition. */
  readonly textGone?: string
  /** Fixed time that must pass, in ms. */
  readonly timeMs?: number
  /** How several unrelated conditions combine. Default all: every supplied condition must be met. */
  readonly match?: 'all' | 'any'
  /** Also wait for page load (readyState interactive/complete). Default true only when no other condition is supplied. */
  readonly loaded?: boolean
}

/** One wait condition's final evidence. */
export interface BrowserWaitCondition {
  readonly kind: 'text' | 'textGone' | 'url' | 'selector' | 'time' | 'load'
  readonly expected: string
  readonly satisfied: boolean
  readonly actual?: string
}

/** Outcome of a wait: whether the condition was met before the budget ran out. */
export interface BrowserWaitResult {
  readonly ready: boolean
  /** Why the wait ended: 'condition met' or a short explanation of the miss. */
  readonly reason: string
  /** Human-readable conditions that were met. */
  readonly satisfied?: readonly string[]
  /** Human-readable conditions still missing when the wait ended. */
  readonly missing?: readonly string[]
  /** Per-condition evidence. */
  readonly conditions?: readonly BrowserWaitCondition[]
}

/**
 * A screenshot of the current page state. `dataUrl` is a base64 data URL the
 * tool layer renders directly; the live view itself never crosses the wire
 * (the human watches the real view in the desktop shape).
 */
export interface BrowserScreenshotResult {
  /** Base64 data URL of the capture (PNG or JPEG per the request). */
  readonly dataUrl: string
  /** Pixel size of the image in `dataUrl`, when the capture was measured and scaled.
   *
   * Present when the request carried `maxWidth`/`maxHeight` and the layout metrics were
   * readable: the scaling happens inside CDP through a clip, and without this the only way to
   * learn what came back was to decode the data URL. Undefined means "not measured", which is
   * also what an unscaled capture reports. */
  readonly width?: number
  readonly height?: number
  /** File path the capture was also saved to, when the request asked for it. */
  readonly path?: string
}

/** Screenshot capture options. */
export interface BrowserScreenshotRequest {
  /** Capture the full scrollable page instead of the viewport. Default false. */
  readonly fullPage?: boolean
  /** Absolute file path to also save the image to (for vision-tool reads). */
  readonly savePath?: string
  /**
   * Image format. Default 'png'. JPEG is only available on the self-hosted
   * native capture path; the desktop-shell CDP fallback always returns PNG
   * (CDP JPEG hangs on Electron 43 — a documented platform defect).
   */
  readonly format?: 'png' | 'jpeg'
  /** JPEG quality 1-100 (default 80); ignored for PNG. */
  readonly quality?: number
  /** Downscale to fit within this width (aspect preserved). */
  readonly maxWidth?: number
  /** Downscale to fit within this height (aspect preserved). */
  readonly maxHeight?: number
  /**
   * Capture only this region, in document CSS pixels. Used by the reference
   * service for a masked visible-region snapshot; the tool layer does not
   * expose it, so ordinary screenshots keep their existing behaviour.
   */
  readonly clip?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
}

/** Download options: fetch a URL into a local file, keeping the session's cookies. */
export interface BrowserDownloadRequest {
  /** The URL to download. */
  readonly url: string
  /** Absolute path of the file to write. */
  readonly savePath: string
}

/** Non-secret network facts a carrier can prove about one download response. */
export interface BrowserDownloadNetworkEvidence {
  /** Which trusted browser path produced the response bytes. */
  readonly mechanism: 'browser-session-network'
  /** Origin of the final response after redirects; never the full URL, whose query can carry secrets. */
  readonly finalOrigin: string
  /** HTTP status of the final response. */
  readonly status: number
  /** Whether the request followed at least one redirect. */
  readonly redirected: boolean
  /** Bytes received from the response stream. */
  readonly bytes: number
  /** SHA-256 of the response stream bytes, lowercase hex. */
  readonly sha256: string
}

/** Non-secret provenance evidence tying the committed artifact to the browser response stream. */
export interface BrowserDownloadProvenance {
  /** Which trusted browser path produced the response bytes. */
  readonly mechanism: 'browser-session-network'
  /** Origin of the final response after redirects; never the full URL, whose query can carry secrets. */
  readonly finalOrigin: string
  /** HTTP status of the final response. */
  readonly status: number
  /** Whether the request followed at least one redirect. */
  readonly redirected: boolean
  /** True when the response-stream digest and the committed-file digest match exactly. */
  readonly networkVerified: boolean
}

/** Non-secret evidence about the file a download committed. */
export interface BrowserDownloadResult {
  /** The admitted local path. */
  readonly path: string
  /** Bytes read from the committed file while hashing it. */
  readonly bytes?: number
  /** SHA-256 digest of those committed-file bytes, lowercase hex. This is an artifact hash, not by itself proof of network origin. */
  readonly sha256?: string
  /** Browser-network provenance for the artifact, when the carrier supplies a trusted network path. */
  readonly provenance?: BrowserDownloadProvenance
}

/** A serializable cookie, exported from or imported into the browser session. */
export interface ExportedCookie {
  /** Cookie URL (scheme + domain + path), as accepted by cookies.set. */
  readonly url: string
  readonly name: string
  readonly value: string
  readonly domain?: string
  readonly path?: string
  readonly secure?: boolean
  readonly httpOnly?: boolean
  readonly expirationDate?: number
}

/**
 * Execute arbitrary JavaScript in the session's page context. This is the
 * primary interaction path — DOM-referenced, not screen-coordinate-based:
 * focus/input/click go through the page's own JS (native setters for
 * framework-controlled inputs), matching how a human-driven agent operates.
 */
export interface BrowserExecuteRequest {
  /** The JavaScript expression to evaluate in the page context. */
  readonly script: string
  /** Optional arguments injected into the script scope as `arguments[0..n]`. */
  readonly args?: readonly unknown[]
  /** Evaluation budget in ms; a wedged page rejects with a timeout. Default 30000. */
  readonly timeoutMs?: number
  /**
   * Plugin-owned fixed infrastructure script. Tool handlers must never forward caller-controlled
   * script text with this marker; it exists so probes, annotations, and reference capture do not
   * depend on the operator's arbitrary-script permission.
   */
  readonly trustedInternal?: boolean
}

/**
 * Fixed page operations implemented by the provider. Strings are serialized as data.
 * Arbitrary JavaScript is handled only by BrowserExecuteRequest.
 */
export type BrowserPageOperationRequest =
  | { readonly operation: 'install' }
  | { readonly operation: 'probe'; readonly method: BrowserProbeMethod; readonly args?: readonly unknown[] }
  | { readonly operation: 'text'; readonly text: string }
  | { readonly operation: 'url' }
  | { readonly operation: 'pulse' }
  | ({ readonly operation: 'snapshot' } & BrowserSnapshotRequest)
  | { readonly operation: 'detectChallenge' }
  | { readonly operation: 'pageEpoch' }
  | { readonly operation: 'fillSavedLogin'; readonly credentialId: string; readonly origin: string; readonly expectedEpoch?: unknown }
  | { readonly operation: 'getNetworkHistory'; readonly reset?: boolean }
  | ({ readonly operation: 'waitFor' } & BrowserWaitRequest)
  | ({ readonly operation: 'a11y' } & BrowserA11yRequest)
  | { readonly operation: 'fetch'; readonly url: string; readonly init: { readonly method?: string; readonly headers?: Readonly<Record<string, string>>; readonly body?: string; readonly timeoutMs?: number; readonly maxBytes?: number; readonly redirect?: 'follow' | 'error' } }
  | { readonly operation: 'drag'; readonly from: { x: number; y: number }; readonly to: { x: number; y: number }; readonly steps: number }
  | { readonly operation: 'pointer'; readonly action: 'down' | 'move' | 'up'; readonly x?: number; readonly y?: number }
  | { readonly operation: 'hover'; readonly x: number; readonly y: number }
  | { readonly operation: 'upload'; readonly target: { by: 'css' | 'text' | 'xpath'; value: string }; readonly file: { name: string; mime: string; base64: string } }
  | ({ readonly operation: 'scrape' } & BrowserScrapeRequest)
  | ({ readonly operation: 'content' } & BrowserContentRequest)
  | ({ readonly operation: 'getValue' } & BrowserGetValueRequest)
  | ({ readonly operation: 'setValue' } & BrowserSetValueRequest)
  | ({ readonly operation: 'check' } & BrowserCheckRequest)
  | ({ readonly operation: 'selectOption' } & BrowserSelectRequest)
  | ({ readonly operation: 'clearField' } & BrowserClearRequest)
  | ({ readonly operation: 'fillForm' } & BrowserFillRequest)
  | ({ readonly operation: 'click' } & (BrowserClickRequest | { readonly target: BrowserElementTarget }))
  | ({ readonly operation: 'clickSequence' } & BrowserClickSequenceRequest)
  | ({ readonly operation: 'type' } & BrowserTypeRequest)
  | ({ readonly operation: 'scroll' } & BrowserScrollRequest)
  | ({ readonly operation: 'key' } & BrowserKeyRequest)
  | ({ readonly operation: 'navigate' } & BrowserNavigateRequest)
  | { readonly operation: 'reload' }
  | { readonly operation: 'back' }
  | { readonly operation: 'forward' }

/** Provider-owned probe operations; JavaScript properties such as constructor are excluded. */
export type BrowserProbeMethod = 'read' | 'clear' | 'settle' | 'find' | 'overlayAt' | 'summary' | 'scanRoots'
  | 'findText' | 'hoverAt' | 'setDialogPolicy' | 'dialogStatus' | 'setNetworkBodyCapture' | 'networkCursor' | 'dataSources' | 'loginStatus' | 'checkoutEvidence' | 'locate'
/**
 * Result of an execute. Mirrors CDP `Runtime.evaluate` semantics: either a
 * value (by value, not by reference) or the exception thrown.
 */
export type BrowserExecuteResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly exception: string }

/**
 * One interactive element in a snapshot, with a stable reference number the
 * tool layer (and the model) can cite to target the element.
 */
export interface BrowserSnapshotElement {
  /** 1-based reference number, stable for the lifetime of one snapshot. */
  readonly ref: number
  /** Element kind: 'input' | 'button' | 'link' | 'textarea' | 'select' | 'checkbox' | 'other'. */
  readonly kind: string
  /** Text content or placeholder/label, truncated for the snapshot. */
  readonly label: string
  /** Best-effort CSS selector; may be empty when none is derivable. */
  readonly selector: string
  /** Viewport-relative center, for coordinate fallbacks. */
  readonly x: number
  readonly y: number
  /**
   * True when the element lives inside a same-origin iframe: coordinates are still
   * top-document, and snapshot/a11y refs already resolve into the frame — pass the
   * printed ref back as target.ref. Cross-origin frames fail closed and never appear.
   */
  readonly frame?: boolean
  /** Internal observation citation: deep-DOM root index that owns selector. Not model-facing output. */
  readonly rootIndex?: number
  /** Internal CDP target id for a cross-origin frame element. */
  readonly frameTargetId?: string
  /** Internal CDP frame id for a cross-origin frame element. */
  readonly frameId?: string
  /** Internal exact origin of the frame document. */
  readonly frameOrigin?: string
  /** Internal CDP backend node id for a closed-shadow element. */
  readonly backendNodeId?: number
  /** Internal marker for an element inside a closed shadow root. */
  readonly closedShadow?: boolean
  /** Internal viewport priority evidence used when frame observations are merged. */
  readonly observationPosition?: 'above fold' | 'below fold' | 'in viewport'
  readonly observationInView?: boolean
  readonly observationNear?: boolean
  readonly observationLandmark?: string
  readonly observationChrome?: boolean
  readonly observationWidth?: number
  readonly observationHeight?: number
}

/** Bounded scope for the fixed snapshot operation. */
export interface BrowserSnapshotRequest {
  /** CSS selector limiting collection to matching region(s), including open-shadow/iframe traversal. */
  readonly selector?: string
  /** Internal observation citation: deep-DOM root index in which selector is scoped. */
  readonly rootIndex?: number
  /** Maximum DOM depth below the scoped root; omitted means unlimited. */
  readonly depth?: number
  /** Restrict collection to elements intersecting the current viewport. Default false. */
  readonly viewportOnly?: boolean
}

/** Count of controls a truncated observation omitted within one landmark region. */
export interface BrowserOmittedRegion {
  /** Landmark region the omitted controls live in: nav | header | main | aside | footer | dialog | other. */
  readonly region: string
  /** Number of omitted controls in this region and position. */
  readonly count: number
  /** Where the omitted controls sit relative to the current viewport. */
  readonly position?: 'above fold' | 'below fold' | 'in viewport'
}

/**
 * AI-friendly page snapshot: a compact, numbered inventory of interactive
 * elements plus page facts. Not raw HTML — the model dialogues with this.
 */
export interface BrowserSnapshotResult {
  /** Final page URL. */
  readonly url: string
  /** Page title, if any. */
  readonly title?: string
  /** Numbered interactive elements. */
  readonly elements: readonly BrowserSnapshotElement[]
  /** True when the snapshot was truncated (element cap reached). */
  readonly truncated: boolean
  /** Probe mutation generation captured atomically with these rows, when available. */
  readonly mutationGeneration?: number
  /** Human-verification challenge blocking the page, when one is detected. */
  readonly challenge?: BrowserChallenge
  /**
   * True when this is a blank page — no document to read, nothing to drive.
   *
   * Zero elements means two very different things: a page that genuinely has nothing interactive,
   * and a browser that has not opened anything at all. Without this flag they look identical, so a
   * caller can act on a blank page and get a success value back — reported as issue #37, where every
   * tool after a carrier swap answered against `about:blank` while appearing to work.
   *
   * Set for `about:blank` and for a view that has never navigated. A caller seeing it should treat
   * the page as absent, not as empty.
   */
  readonly blank?: boolean
  /** A sentence a caller can show instead of reporting an empty page as a successful read. */
  readonly note?: string
  /**
   * True when the page draws its interface on a canvas, so no DOM element exists to collect.
   *
   * Distinct from `blank`: the page is fully rendered and interactive, just not as elements. A
   * caller must switch to a screenshot and coordinate input rather than conclude the page is empty.
   */
  readonly canvas?: boolean
  /** Landmark-region counts of controls left out when the snapshot was truncated. */
  readonly omittedRegions?: readonly BrowserOmittedRegion[]
}

/**
 * One node of the accessibility tree, with a stable reference number the
 * model can cite. Roles/names prefer Chrome's `computedRole`/`computedName`
 * with tag/attribute inference as fallback; coordinates are top-document
 * viewport-relative so the node can also be driven by click/type.
 */
export interface BrowserA11yNode {
  /** 1-based reference number, stable for the lifetime of one a11y call. */
  readonly ref: number
  /** ARIA role: button | link | textbox | checkbox | radio | combobox | … */
  readonly role: string
  /** Accessible name (aria-label, label text, placeholder, own text, …). */
  readonly name: string
  /**
   * Current value of input-like nodes; absent when the node has none.
   *
   * The provider produces `null` for "not applicable" and the tool layer drops it, so absence
   * and null mean the same thing here — which is what the output schema declares (`string`,
   * not nullable). Saying `string | null` described the provider's internal shape rather than
   * the contract, and the two disagreed at every call.
   */
  readonly value?: string
  /** ARIA/DOM states: enabled/disabled/checked/unchecked/expanded/… */
  readonly states: readonly string[]
  /** Tree depth: relative to the scoped region when `selector` is used, otherwise DOM depth. */
  readonly depth: number
  /** Element tag name (lowercase). */
  readonly tag: string
  /**
   * A CSS selector for this node, when one can be derived from its id or name.
   *
   * Empty for the many elements that have neither. Present because a role and a name are not
   * always enough to target a node: `{by: 'text'}` matches an accessible name only loosely,
   * and this is what lets a caller point at the exact element it was shown.
   */
  readonly selector: string
  /** Viewport-relative center, for coordinate fallbacks. */
  readonly x: number
  readonly y: number
  /** True when the node lives inside a same-origin iframe. */
  readonly frame?: boolean
  /** Internal observation citation: deep-DOM root index that owns selector. Not model-facing output. */
  readonly rootIndex?: number
  /** Internal CDP target id for a cross-origin frame node. */
  readonly frameTargetId?: string
  /** Internal CDP frame id for a cross-origin frame node. */
  readonly frameId?: string
  /** Internal exact origin of the frame document. */
  readonly frameOrigin?: string
  /** Internal CDP backend node id for a closed-shadow node. */
  readonly backendNodeId?: number
  /** Internal marker for a node inside a closed shadow root. */
  readonly closedShadow?: boolean
  /** Internal viewport priority evidence used when frame observations are merged. */
  readonly observationPosition?: 'above fold' | 'below fold' | 'in viewport'
  readonly observationInView?: boolean
  readonly observationNear?: boolean
  readonly observationLandmark?: string
  readonly observationChrome?: boolean
  readonly observationWidth?: number
  readonly observationHeight?: number
}

/** A11y tree request: what to include, where to look, and how many nodes to return. */
export interface BrowserA11yRequest {
  /** Internal observation citation: deep-DOM root index in which selector is scoped. */
  readonly rootIndex?: number
  /** Include hidden elements (display:none, hidden, aria-hidden). Default false. */
  readonly includeHidden?: boolean
  /** Maximum nodes returned. Default 500; clamped to 10-5000. */
  readonly maxNodes?: number
  /** Optional CSS selector limiting collection to matching region(s); useful on large dynamic pages. */
  readonly selector?: string
  /** Maximum depth below the scoped root; omitted means unlimited. */
  readonly depth?: number
  /** Restrict collection to nodes intersecting the current viewport. Default false. */
  readonly viewportOnly?: boolean
}

/** The page's accessibility tree, flattened into a numbered node list. */
export interface BrowserA11yResult {
  /** Final page URL. */
  readonly url: string
  /** Page title, if any. */
  readonly title?: string
  /** Number of nodes returned. */
  readonly count: number
  /** Flattened a11y nodes (depth restores the tree). */
  readonly nodes: readonly BrowserA11yNode[]
  /** True when the result was truncated (maxNodes reached). */
  readonly truncated: boolean
  /** Probe mutation generation captured atomically with these nodes, when available. */
  readonly mutationGeneration?: number
  /** Landmark-region counts of nodes left out when the tree was truncated. */
  readonly omittedRegions?: readonly BrowserOmittedRegion[]
}

/**
 * A detected human-verification (bot-detection / CAPTCHA) challenge blocking
 * the page. Detection is best-effort and marker-based; a clean result is not a
 * guarantee that no challenge exists.
 */
export interface BrowserChallenge {
  /** Whether a challenge currently blocks the page. */
  readonly blocked: boolean
  /** Machine-readable kind, e.g. cloudflare | hcaptcha | recaptcha | turnstile | slider | access-denied | ip-block. */
  readonly kind?: string
  /** Short human-readable description, e.g. 'Cloudflare "Just a moment" interstitial'. */
  readonly reason?: string
  /** What to do about it: takeover (human verification), wait, retry, or environment (network refused). */
  readonly recovery?: 'takeover' | 'wait' | 'retry' | 'environment'
  /** HTTP status of the main document, when known. */
  readonly status?: number
}

/**
 * Content fetch formats. `html` is the raw DOM; `markdown` is a structured
 * reading view; `txt` is plain text (smallest); `json` is structured data.
 */
export type BrowserContentFormat = 'html' | 'markdown' | 'txt' | 'json'

/** Content fetch request: format, optional selector scoping, and caps. */
export interface BrowserContentRequest {
  /** Desired format. */
  readonly format: BrowserContentFormat
  /** Optional CSS selector limiting the fetch to one region (e.g. `#main`). */
  readonly selector?: string
  /** Maximum characters of the returned content. */
  readonly maxChars?: number
  /** Evaluation timeout in ms; the fetch aborts after this. Default 30000. */
  readonly timeoutMs?: number
}

/** A fetched page content in the requested format. */
export interface BrowserContentResult {
  /** The content in the requested format, capped at `maxChars`. */
  readonly content: string
  /** True when the content was truncated. */
  readonly truncated: boolean
}

/**
 * A tab inside a browser session. Tabs share the session's profile/cookies
 * and are switchable without losing state.
 */
export interface BrowserTab {
  /** Stable tab id within the session. */
  readonly id: import('./handles.ts').BrowserTabWireId
  /** Current URL, or empty for a blank tab. */
  readonly url: string
  /** Page title, if any. */
  readonly title?: string
  /** Whether this tab is the active one. */
  readonly active: boolean
}

/**
 * One passive preview frame: an encoded image plus its dimensions.
 *
 * The image is a data URL so it travels the existing JSON seam unchanged; the media type is part of
 * the URL rather than a separate field because every consumer needs them together.
 */
export interface BrowserPreviewFrame {
  readonly dataUrl: string
  readonly width?: number
  readonly height?: number
}

/** One page a carrier holds, whether or not this plugin created it. */
export interface CarrierPage {
  /** Canonical owner/session/tab identity used to address the page. */
  readonly id: import('./handles.ts').BrowserTabWireId
  readonly url: string
  readonly title?: string
}

/**
 * Why a carrier reported that it can no longer be used.
 *
 * Two different failures reach the same fallback, and saying which one is the difference between a
 * message a user can act on and one that misleads them:
 *
 * - `shell-exited`: the shell process behind the carrier is gone. Its published endpoint stops
 *   being refreshed, which is the condition the fallback was originally written for.
 * - `panel-unusable`: the shell is alive and answering, but its sidebar panel cannot provide a page
 *   — on a shell that renders that panel as an iframe there is no webContents and no CDP endpoint,
 *   so the carrier is undrivable rather than merely unready.
 *
 * The fallback announced the first of these unconditionally, so a `panel-unusable` fallback told
 * the user their desktop shell had exited while it was running normally. Reported as such.
 */
export type CarrierLossReason = 'shell-exited' | 'panel-unusable'

/** Request to open a URL: into the active tab or a new tab. */export interface BrowserOpenRequest {
  /** The URL to open. */
  readonly url: string
  /** Open in a new tab (parallel). Default false (reuse the active tab). */
  readonly newTab?: boolean
  /** Caller-declared presentation intent; undefined preserves the legacy visible behavior. */
  readonly presentation?: 'visible' | 'background'
}

/**
 * A browser-capable backend. Registered with `ctx.browser.registerBrowserProvider`.
 * `id` is a stable string, unique across the seam.
 */
/** Capability descriptor a provider reports about the carrier behind its execution port. */
export interface BrowserCarrierCapabilities {
  /** Mechanism-level abilities tools may require without naming the carrier. */
  readonly carrier: CarrierCapabilities
  /** Machine-readable feature ids this provider can execute through its port. */
  readonly features: readonly string[]
  /** Machine-readable limits a caller must not infer away from method existence. */
  readonly limitations: readonly string[]
}

/** Session-scoped operation journal boundary shared by carriers and the runtime. */
export interface BrowserOperationJournal {
  entries(session: BrowserSessionId): readonly BrowserHistoryEntry[]
  record(session: BrowserSessionId, action: string, params: Record<string, unknown>, ok: boolean, detail?: { result?: string; error?: string }): BrowserHistoryEntry
  clear(session: BrowserSessionId): void
}

/** Read-side projection of the host-owned persistent visited-page history. */
export interface BrowserVisitedHistoryReader {
  list(options?: { readonly limit?: number; readonly domain?: string; readonly query?: string; readonly session?: string }): readonly VisitedPage[]
}

export interface BrowserProvider {
  readonly id: string
  /** Session operation journal owned outside the carrier implementation. */
  readonly operationJournal: BrowserOperationJournal
  /** Physical carrier label for diagnostics when it differs from the implementation id. */
  readonly carrierName?: string
  /** Self-reported carrier capabilities: the mechanism contract behind this execution port. */
  readonly capabilities: BrowserCarrierCapabilities
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /**
   * Open a new session. The provider mints the session id and prepares its
   * backing surface (a view, a headless page, and so on). Sessions are isolated from
   * each other in what they OWN — tabs, the active tab, history, the view — so one
   * session must not be visible to any other session's caller.
   *
   * That isolation stops at the browser's own state, and is not meant to go further:
   * cookies, logins and site storage are deliberately shared by every session, because
   * every session drives the same browser and "sign in once, use it everywhere" is the
   * point of using a real one. Reads that hand that state to a caller (see
   * `flushAuth`) are scoped to the page in question, which is least exposure rather
   * than a claim that the jar is per-session.
   * @param label - optional human-readable label (e.g. the calling DSH task
   * id) the provider may surface on the visible surface (window title) so a
   * human can tell which task's page is currently shown.
   */
  open(label?: string): Promise<BrowserSessionId>
  /** Bind an existing carrier page to this session without navigating or creating a page. */
  bindPage?(session: BrowserSessionId, pageId: import('./handles.ts').BrowserTabWireId): Promise<void>
  /** Open a URL, optionally in a new tab. Honor `signal` for cancellation. */
  openUrl(session: BrowserSessionId, request: BrowserOpenRequest, signal?: AbortSignal): Promise<void>
  /** List the session's tabs. */
  listTabs(session: BrowserSessionId): Promise<readonly BrowserTab[]>
  /** Switch to a tab by id. Unknown id -> `BROWSER_TAB_UNKNOWN`. */
  switchTab(session: BrowserSessionId, tabId: import('./handles.ts').BrowserTabWireId, options?: { readonly user?: boolean }): Promise<void>
  /** Close one tab. Closing the active tab activates the next. */
  closeTab(session: BrowserSessionId, tabId: import('./handles.ts').BrowserTabWireId): Promise<void>
  /** Close every tab and reset the session's state. */
  reset(session: BrowserSessionId): Promise<void>
  /** Execute JS in the active tab's page context. */
  execute(session: BrowserSessionId, request: BrowserExecuteRequest, signal?: AbortSignal): Promise<BrowserExecuteResult>
  /** Execute one fixed browser operation without granting arbitrary page scripting. */
  pageOperation(session: BrowserSessionId, request: BrowserPageOperationRequest, signal?: AbortSignal): Promise<BrowserExecuteResult>
  /** Capture the current page. Honor `signal` for cancellation. */
  screenshot(session: BrowserSessionId, request?: BrowserScreenshotRequest, signal?: AbortSignal): Promise<BrowserScreenshotResult>
  /**
   * Capture the active page WITHOUT presenting it, for a remote live view (issue #34).
   *
   * Optional, and it must stay optional: a third-party provider that cannot do this simply does not
   * offer watching, while every existing tool keeps working. That is the design's requirement, not
   * a convenience — a mandatory member would make every provider implement a feature most never
   * need.
   *
   * The contract is narrower than {@link screenshot} in every direction: viewport only, no save
   * path, no full page, and no side effects on what the host displays. A provider that would have to
   * focus, restore, expand or recreate anything to produce a frame must throw
   * BROWSER_PREVIEW_UNAVAILABLE instead — the viewer shows a paused state, it does not rearrange the
   * host's screen.
   */
  capturePassive?(session: BrowserSessionId, signal?: AbortSignal): Promise<BrowserPreviewFrame>
  /**
   * The sessions a viewer may watch. Only meaningful alongside {@link capturePassive}.
   *
   * Exists because the provider names its sessions and the browser page cannot know one; served as
   * ids only, so the panel can address a session without being told what is in it.
   */
  watchableSessions?(): readonly BrowserSessionId[]
  /** Download a URL to a local file. Honor `signal` for cancellation. */
  download(session: BrowserSessionId, request: BrowserDownloadRequest, signal?: AbortSignal): Promise<BrowserDownloadResult>
  /** Export the session's cookies (login state). */
  flushAuth(session: BrowserSessionId): Promise<readonly ExportedCookie[]>
  /** Import cookies into the session (restore login state). */
  restoreAuth(session: BrowserSessionId, cookies: readonly ExportedCookie[]): Promise<number>
  /**
   * Optional: whether a session is still live. A session can end outside the
   * tool layer — the human closed the browser window — so a cached id must be
   * checked before it is reused. Providers that never end a session on their own
   * can omit this, and callers treat absence as "still live".
   * @param session - the session id to test.
   */
  exists?(session: BrowserSessionId): boolean
  /** Close the session and destroy its backing surface. Idempotent. `releasePages` asks for
   *  the conversation's pages to go too — the explicit reset's "close it entirely" — instead
   *  of leaving that to the session-end setting. */
  close(session: BrowserSessionId, options?: { readonly releasePages?: boolean }): Promise<void>
}

/**
 * One visited page in the persistent browsing history — the durable record that
 * outlives sessions, unlike {@link BrowserHistoryEntry}, which is a
 * session-scoped operation log (navigate/click/type/…).
 */
export interface VisitedPage {
  /** Epoch milliseconds when the visit was recorded. */
  readonly at: number
  /** Absolute URL of the visited document. */
  readonly url: string
  /** Document title at visit time, when the page exposed one. */
  readonly title?: string
  /** Session/task label that drove the visit, when the provider knows it. */
  readonly session?: string
}

/** One recorded browser operation, in chronological order (seq 1, 2, 3…). */
export interface BrowserHistoryEntry {
  /** Monotonic sequence number within the session. */
  readonly seq: number
  /** The operation name. Replayable: navigate | execute | click | type.
   *  Also recorded (non-replayable): fill | download | flushAuth | restoreAuth | fetch | upload. */
  readonly action: string
  /** The operation's arguments. */
  readonly params: Record<string, unknown>
  /** Whether the operation succeeded. */
  readonly ok: boolean
  /** Truncated result text, when the operation returned one. */
  readonly result?: string
  /** Error text, when the operation failed. */
  readonly error?: string
  /** Epoch millis of the operation. */
  readonly at: number
}

/**
 * Typed browser error with a machine-routable, open-string `code` and chained
 * `cause`. Consumers must tolerate provider-specific codes. Shared codes cover
 * unavailable, missing, unusable, ambiguous, or duplicate providers, unknown
 * or closed sessions, cancellation, and provider failure; a provider adds its
 * own (e.g. `BROWSER_CDP_ATTACH_FAILED`).
 */
export class BrowserError extends HarnessError {}

/** What a browser carrier can do for a tool call; tools ask for one capability instead of naming carriers. */
export interface CarrierCapabilities {
  /** A live Chrome DevTools Protocol session drives the page. */
  readonly cdp: boolean
  readonly liveSnapshot: boolean
  readonly interaction: boolean
  readonly screenshot: boolean
  readonly nativeTabs: boolean
  readonly backgroundRender: boolean
  readonly takeover: boolean
  readonly referenceCapture: boolean
}

export type CarrierCapability = keyof CarrierCapabilities

/** A CDP-backed page: the plugin browser, an attached system browser or the desktop sidebar. */
export const CDP_CARRIER_CAPABILITIES: CarrierCapabilities = Object.freeze({
  cdp: true, liveSnapshot: true, interaction: true, screenshot: true,
  nativeTabs: true, backgroundRender: true, takeover: true, referenceCapture: true,
})

/** The Web sidebar's iframe: it can be navigated, nothing else. */
export const WEB_PANEL_CAPABILITIES: CarrierCapabilities = Object.freeze({
  cdp: false, liveSnapshot: false, interaction: false, screenshot: false,
  nativeTabs: false, backgroundRender: false, takeover: false, referenceCapture: false,
})

/** A tool needed a capability the current carrier lacks. */
export class CarrierCapabilityError extends BrowserError {
  readonly capability: CarrierCapability
  constructor(capability: CarrierCapability, message: string) {
    super(message, 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE')
    this.name = 'CarrierCapabilityError'
    this.capability = capability
  }
}

/**
 * Refuse an operation the carrier cannot perform.
 * @param capabilities - the current carrier's capabilities.
 * @param required - the one capability the operation needs.
 * @param guidance - the refusal the model sees: what is missing and which carrier to switch to.
 */
export function assertCapability(capabilities: CarrierCapabilities, required: CarrierCapability, guidance: string): void {
  if (!capabilities[required]) throw new CarrierCapabilityError(required, guidance)
}
