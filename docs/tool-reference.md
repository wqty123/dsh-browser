# Tool reference

`dsh_browser_tabs` with `action:"list"` and `dsh_browser_session` return versioned opaque handles.
Pass the complete tab `id` unchanged to `dsh_browser_tabs` with `action:"switch"` or
`action:"close"`. Handles include the calling owner and browser session;
raw provider ids (`tab:…`, `page:…`), foreign-owner handles and handles from a
closed/replaced session are refused. List again after a session reset. Handles
identify a target, not authorization. The same handles travel through the runtime,
provider and protocol-4 desktop bridge. The bridge binds them to live native guests
at discovery/adoption and refuses released or replaced bindings. Legacy bridges
must be restarted/upgraded; raw owner/guest/view-id RPC requests are not accepted.

The browser tool catalog follows; a default installation does not expose every tool at once. In the Guard column, ✅ means constrained by the `dsh_browser_restrict` allowlist; – means the tool is not constrained by that allowlist and **does not imply bypassing host permissions**.

## How tools load

| Configuration / mode | Behavior |
| --- | --- |
| `surface: dual` (default) | Minimal 2.0 surface chosen by `ptcRuntimeActive()`. Standard mode: `dsh_browser_code` plus the non-REPL shells open, screenshot, web_fetch and request_takeover. PTC mode: the seven flat primitives open, tabs, snapshot, do (act), web_fetch (fetch), screenshot and request_takeover, plus `dsh_browser_code` as the raw-CDP escape hatch; the code tool never steps aside.  On dual, other tools including `dsh_browser_reference_capture` and `dsh_browser_handoff` are not top-level: reach them inside `dsh_browser_code` via `tools.dsh_browser_reference_capture({...})` or `refs.capture({...})`. `dsh_browser_load_tools` is a legacy grouped-core tool. |
| `surface: core` | Legacy grouped core: common tools are immediately available; `dsh_browser_load_tools` expands the list on demand, and `dsh_browser_code` is also provided. |
| `surface: code` | Exposes only `dsh_browser_code` and takeover tools; the code tool is retained under PTC as well. |
| `surface: tools` | Registers all single-action tools at once and does not use the plugin code tool. |

The legacy core is `open`, `snapshot`, `a11y`, `state`, `screenshot`, `content`, `scrape`, `do`, `wait`, `find`, `request_takeover`, and `help`. Direct input, navigation/tab, public HTTP fetch, debugging, long-task, login and reference tools load by group.

`dsh_browser_load_tools({ groups: ['debug'] })` returns `loaded` for this load and `available` for requested groups already available. Group names: `interaction` (click, input, form, scroll and pointer primitives), `forms` (uploads, dialogs and checkout evidence), `navigation` (page navigation, tabs, downloads), `fetch` (direct public HTTP fetch, single/batch), `debug` (observation, assertions, troubleshooting), `auth` (sign-in status, saved login, session cookies), `reference` (page text/image citation capsules), `tasks` (background browser worker tasks), `session` (session info, reset, restrictions, shortcuts), `more` (others). Loaded tools are not revoked.

## JavaScript batching

`dsh_browser_code` accepts `{ code, timeoutMs? }` (default 120 seconds, maximum 600 seconds) and returns `{ output, ok, calls, images }`. Each task has its own REPL; top-level variables and functions remain available to later cells, and the final expression can be output. Actions run in call order; independent reads can use `Promise.all`. Content already passed to `print()` can still be returned when execution is cancelled or times out; cancellation does not roll back page actions, so verify results before retrying.

Place code like this in `code`:

```js
await tools.dsh_browser_open({ url: 'https://example.com' })
const [content, match] = await Promise.all([
  tools.dsh_browser_content({ format: 'markdown', maxChars: 400 }),
  tools.dsh_browser_find({ text: 'Example Domain' }),
])
print({ content, match })
```

`tools.dsh_browser_<name>(args)` returns that tool's JSON result. It and shortcut functions such as `click` and `goto_url` throw `ToolCallError` on failure, carrying `toolName` and error code `code`. At most 10 independent read-only calls run in parallel; calls that change page state execute one at a time in issue order, and later calls wait for completion. When a cell times out or is cancelled, printed output is still returned together with the calls issued by that cell and their results (`ok`, `error`, or `interrupted`); interrupted actions may already have taken effect, so inspect the page before retrying. Use `await help()` for shortcuts such as `goto_url`, `js`, `scroll(dy)` / `scroll(x, y, dy)`. The same permission, takeover-blocking, and session constraints apply; the code tool does not obtain CDP capability for a Web guest. Thrown browser-tool failures preserve a stable `errorClass` when one is known; older validation failures use stable fallback classes rather than remaining unstructured; common legacy paths infer precise classes such as `invalid_target`, `file_changed`, `page_changed`, `timeout`, or `service_unavailable`.

## Request human takeover

`dsh_browser_request_takeover` accepts `{ reason, instructions? }` and hands the visible sidebar tab of the current conversation to the user; it also works for manually opened Web isolated pages. Wait for `outcome`; only `done` means user-confirmed completion, the shared receipt `ok` mirrors that completion, and the returned `page` must still be checked. Skip or cancel does not mean success. Use this entry for sign-in, CAPTCHA, 2FA, or payment confirmation. If the page probe is available, new trusted human input during the wait is recorded only as a redacted shape (no values or keys; password fields are skipped) and queued with `agent.inject()` as next-step context without waking another turn or taking focus.


`dsh_browser_handoff` (opt-in, issue #503 option B) accepts `{ carrier: 'chrome' | 'edge' | 'electron', reason, url? }` and hands the current task's page to that carrier before a human verification wall. It requires `browser.allowHandoff: true` in the settings (default off; otherwise it fails without switching anything), switches `browser.channel` (persisted), opens the URL in that carrier as a new visible session — the target carrier uses its own profile, so it is a fresh session with no shared cookies or in-progress form state — and returns `{ ok, carrier, previousChannel, url, title?, handedOff, note, next }`. The `note` states the fresh-session boundary when a switch happened. Call `dsh_browser_request_takeover` right after so the human completes the challenge in the visible window. Use it only when a block/recovery reports `takeover`; `handedOff:false` means the channel was already the requested carrier. The switch applies to the whole profile. In the normal plugin process it is applied immediately through the carrier-control seam; split/older runtimes fall back to the settings-file watcher (up to about 6s).
## Fixed steps, observation, and assertions

Page probes collect console, network, and page-script dialog records; drag and hover use the browser's CDP input channel. `fetch` and `XHR` records include status codes; resource-timing records use status code 0.

| Tool | Parameters | Output | Guard | Notes |
| --- | --- | --- | --- | --- |
| `dsh_browser_do` | `steps` (required, max 40), `timeoutMs?`, `autoDismiss?` | `{ ok, completed, total, stoppedAt?, reason?, log[] }` | ✅ | **Runs a sequence of steps in one call**, stops at failure and identifies the step. Step keys (exactly one per step): `open{url}` `tap{target}` `input{target?,value,mode?,checked?,optionValue?,optionText?,optionIndex?,selectSuggestion?,submit?}` `select{target,optionValue|optionText|optionIndex}` `clear{target}` `field{target,text}` `type{text}` `key{key}` `scroll{deltaY}` `back{}` `forward{}` `refresh{}` `sleep_ms{ms}` `wait_text{text}` `wait_gone{text}` `wait_url{url}` `wait_idle{}` `eval{script}` `check{selector|text|url|js}` (assertion) or `check{target,checked?}` (checkbox/radio) `snapshot{}`; these one-key forms are legacy, while canonical objects use `{action:"input",target,value,mode}`. Mutating canonical/legacy action steps return compact `state.refs` after page changes; `{action:"snapshot"}` is for a full ref list inside a batch. `eval`, `wait_js` and `check.js` are gated legacy escape hatches; prefer deterministic steps when one exists. Waiting is condition-based rather than sleep-based; requests older than five seconds are treated as long-poll evidence instead of blocking idle forever. When a `tap` target is covered by a cookie banner/dialog, close that first |
| `dsh_browser_console` | `limit?` (default 20, max 100), `filter?`, `clear?` | `{ entries[], ...effectReceipt }` | – exempt | Latest page console lines (including level); use `clear:true` first to see only later events |
| `dsh_browser_network` | `limit?`, `filter?`, `regex?`, `source?`, `includeStatic?`, `onlyFailures?`, `clear?`, `waterfall?`, `format?`, `captureBodies?` | `{ entries[], ...effectReceipt }` | – exempt | fetch/XHR/resource-timing lines: method, status, type, address, duration; `waterfall:true` adds safe size/protocol/initiator/DNS/connect/TLS/TTFB/download metadata when the page exposes it. Response/request bodies require `captureBodies:true` before the request and are read through `dsh_browser_network_request`; `onlyFailures` keeps 0 and >=400 |
| `dsh_browser_data_sources` | – | `{ url, embedded[], apis[], resources[], declared[] }` | – exempt | Finds where page data lives before DOM scraping: embedded JSON/state shapes, fetch/XHR endpoints, preloaded or declared data endpoints. Shapes/metadata only, never response bodies |
| `dsh_browser_fetch_json` | `url` or `endpoint` (exactly one required), `method?`, `headers?`, `body?`, `allowMutation?`, `verifyUrl?`, `timeoutMs?`, `maxBytes?`, `maxChars?`, `includeHeaders?`, `expectJson?`, `output?` | `{ status, url, bytes, body, requestId, receipt }` | ✅ | Page-context same-origin fetch. GET/HEAD are read-only; other methods require `allowMutation:true`. HTTP statuses are evidence, `endpoint` cites a numbered `data_sources` API row, `output:"artifact"` stores the bounded body in the task workspace, and safe response headers are available with `includeHeaders:true`; failures carry stable `BROWSER_FETCH_JSON_*` error codes. For mutating calls, optional `verifyUrl` names a safe GET endpoint read only after timeout/network uncertainty; the error then includes both network evidence and that explicit read without claiming server state is proven |
| `dsh_browser_wait_for_response` | `urlContains` (required), `status?`, `timeoutMs?` | `{ matched, reason, entry? }` | – exempt | Waits for responses arriving **after this call** (optionally filtered by status); answers “did the submission reach the server”, which a screenshot cannot |
| `dsh_browser_assert` | `selector?` `text?` `url?` `js?` (at least one) | `{ pass, checks[] }` | – exempt | Asserts multiple facts in one call with evidence per check; “clicked” and “form accepted” are different, so assert before retrying |
| `dsh_browser_dialog` | `policy?` (native/accept/dismiss), `limit?` | `{ policy, dialogs[], ...effectReceipt }` | ✅ | Keeps native web-page dialogs by default; explicitly choosing accept or dismiss records and automatically answers alert/confirm/prompt, while native restores native handling |
| `dsh_browser_drag` | `fromX` `fromY` `toX` `toY` (required), `steps?` | `{ reason, ...effectReceipt }` | ✅ | Uses CDP to press, move while held, and release the mouse for sliders, sortable lists, HTML5 drag-and-drop, and canvas. Coordinates are CSS pixels in the current viewport; use `assert` afterward to verify control values, order, or page results |
| `dsh_browser_pointer` | `action` (required), `x?` `y?` | `{ phase?, x?, y?, held?, reason?, ...effectReceipt }` | ✅ | Controls one continuous trusted pointer gesture across calls: `down` presses and holds, `move` drags while held, and `up` releases. Use only for canvas/custom controls that need explicit press-move-release sequencing; navigation or tab-switch invalidation fails closed instead of retargeting another page |
| `dsh_browser_hover` | `target` (required), `settleMs?` | `{ hovered, at, ...effectReceipt }` | ✅ | Moves the browser pointer to the target center, triggering CSS hover styles and mouse events. Targets support `{by, value}` by css, text, or xpath |
| `dsh_browser_doctor` | – | `{ report }` | – exempt | Self-check: URL, active request count, quiet duration, probe installation, counts in the three buffers, and tools restricted for this task |
| `dsh_browser_help` | `topic?` | `{ text }` | – exempt | Topic index (recipes/locate/wait/batch/dialogs/network/verify/recovery/limits) or one topic body |

`tap`'s `target` is the same as `click`: a string matches visible text or an accessible label, or `{by, value, index?}` (`css`/`text`/`xpath`). Multiple visible text matches are refused unless `index` explicitly chooses one.

## Page and navigation

| Tool | Parameters | Output | Guard | Notes |
| --- | --- | --- | --- | --- |
| `dsh_browser_open` | `url` (required), `newTab?`, `presentation?` | snapshot (url/title/elements/truncated/challenge) + `...effectReceipt` | ✅ | Opens a URL and returns a snapshot with numbered elements; `newTab: true` opens in a new tab. `presentation:"visible"` (default) is for a page the human explicitly asked to see; `presentation:"background"` is for scraping/extraction/background automation, falls back to the builtin carrier when no panel exists, and automatically escalates a human-verification page for takeover |
| `dsh_browser_wait` | `timeoutMs?`, `text?`, `textGone?`, `url?`, `selector?`, `timeMs?`, `match?`, `loaded?` | `{ ready, reason, satisfied?, missing?, conditions? }` | – | Waits for text to appear/disappear, a URL or selector to match, or fixed time to pass; unrelated conditions are conjunctive by default (`match:"any"` completes at the first). Page load is an extra condition only when `loaded:true` or no other condition is supplied. A miss does not throw and returns the still-missing conditions |
| `dsh_browser_snapshot` | `coords?`, `diff?`, `output?`, `selector?`, `ref?`, `depth?`, `viewportOnly?`, `selectors?` | snapshot | – | Numbered list of interactive elements (inputs/buttons/links) for targeting and clicking; crosses same-origin iframes and Shadow DOM, marking iframe elements as `frame`. Positional selector chains stay on the structured rows for targeting but are hidden from the printed listing by default (pass `selectors: true` to print them); unscoped reads fill the budget viewport-first — in-viewport main content before off-screen header/nav chrome — and truncated listings end with a landmark summary of what was omitted. `viewportOnly: true` restricts the listing to elements intersecting the current viewport. `diff:true` renders a compact delta from the previous snapshot in the same task/session (first call is the full baseline), reducing repeat-observation token cost. `output=auto` writes very large rendered observations into the task workspace as a full artifact and keeps at most 80 rows inline; `output=inline` preserves the legacy all-inline form. `selector` scopes collection to matching region(s) across open shadow roots/same-origin frames; `ref` uses a prior selector-backed observation ref as that region; `depth` bounds DOM depth below the scoped root  The structured result and printed header report `layoutEpoch`; pass it back as `layoutEpoch` with coordinate click/drag/pointer calls so a later resize, scroll or reflow fails closed instead of using stale coordinates. |
| `dsh_browser_a11y` | `includeHidden?`, `maxNodes?` (10-5000, **default 150**), `selector?`/`ref?`, `coords?`, `output?`, `viewportOnly?`, `selectors?` | `{ url, title?, count, nodes[], truncated }` | – | Accessibility tree, optionally scoped to CSS region(s) by `selector` or a prior ref with selector evidence on large dynamic pages (depth is relative to each scope): each interactive node's `role`/`name`/`value`/`states`/`depth`/`tag`/`selector`, preferring Chrome `computedRole`/`computedName`, crossing same-origin iframes and Shadow DOM. **Coordinates are omitted by default** (pass `coords: true` when pixel positions are needed; for text-driven targeting use node `name` with `dsh_browser_click` target `{by:"text"}`). Selector chains are likewise hidden from the printed tree by default (`selectors: true` opts in) while remaining on the structured nodes; unscoped reads prioritize in-viewport main content over off-screen chrome, `viewportOnly: true` reads only the current viewport, and truncated trees end with a landmark summary of what was omitted. `states` **omits the literal `enabled` (`unchecked`, `collapsed`, etc. still print)** — no `states=` means enabled; indentation is one space per depth level. `output=auto` writes very large rendered trees into the task workspace as a full artifact and keeps at most 80 nodes inline; `output=inline` preserves the legacy all-inline form |
| `dsh_browser_content` | `format` (html/markdown/txt/json, required), `selector?`, `maxChars?`, `output?`, `timeoutMs?` | `{ content, truncated }` | – | Extracts page content; `selector` limits the region. **Character limits depend on format** (defaults): `html`/`json` **50,000**, `txt`/`markdown` **20,000**, overridden per call with `maxChars`; truncated results end with narrowing guidance. `output=auto` writes large bounded content to a task-workspace artifact and keeps a 4,000-character preview inline; `artifact` forces that form. `json` returns `{"html": "<element outerHTML>", "tag": "<tag name>"}` — not an empty object (DOM nodes have no enumerable properties, so `JSON.stringify` on an element yields only `{}`) |
| `dsh_browser_find` | `mode?` (`text`/`regex`/`semantic`), `text`/`regex`, `description?`, `limit?`, `maxResults?`, `all?`, `selector?`, `includeHidden?` | `{ count, hits[], truncated?, status?, confidence?, candidates?, evidence? }` | – | Unified lookup: text/regex searches accessibility names/values and semantic locates visible controls from natural language with confidence/candidates. Returns actionable refs with role/name/state/context or coordinates. Defaults to 5 hits, caps text/regex at 50 (`all:true` keeps the legacy 50-hit form when `maxResults` is omitted), caps semantic candidates at 10, and `selector` can scope large text/regex searches |
| `dsh_browser_checkout_evidence` | – | `{ status, exactOrigin, merchant, title, totals[], cardFields[], paymentButtons[], checkoutButtons[], riskSignals[], evidence[] }` | – exempt | Read-only checkout/payment evidence pack; never reads values, fills payment data, clicks, or submits |
| `dsh_browser_login_status` | – | `{ status, usernameField, passwordField, providerButtons[], codeFields[], evidence[], exactOrigin }` | – exempt | Read-only sign-in surface classification and control evidence; never reads or fills credential values |
| `dsh_browser_state` | – | `{ summary, evidence, snapshotCost? }` | – | Compact “what is on screen”: URL/title/load state, requests in flight, ignored long-poll count, quiet time, control counts, scroll, viewport/DPR, trusted human-input generation, selection, first visible text, plus a unified evidence object (document generation, DOM counts, viewport, network quiet/in-flight, trusted-human-input baseline) and cumulative snapshot character/approximate-token cost when snapshots were taken |
| `dsh_browser_challenge` | – | `{ blocked, kind?, reason?, hint? }` | – | Detects human verification (CAPTCHA/Cloudflare/reCAPTCHA/hCaptcha/Turnstile); ask the user when blocked |

## Page actions

`dsh_browser_open` and mutating browser actions append one receipt shape: `ok`, `action`, `target`, `dispatch`, `outcome`, and `next`; page mutations may also carry `verified`, `pageChanged`, `navigated?`, `url?`, `note`, and `state.refs`. This covers page actions (`click`, `input`, legacy `type`/`fill`/`set_value`, `key`, `scroll`, `drag`, `pointer`, `upload`, `hover`, `execute`), history/reload mutations (`back`, `forward`, `refresh`), and browser/session mutations (`switch_tab`, `close_tab`, `reset`, `replay`, `shortcuts`, `auth`, `download`, `fill_saved_login`, `restrict`, `file_grant`, dialog/console/network buffer or capture changes, `request_takeover`, and reference capture/reveal). `pointer.phase` remains its phase echo; `action` is the canonical receipt action. A central guard refuses a third unchanged repeat of the same failing tool call with `BROWSER_REPEATED_FAILURE`/`repeated_failure`; re-observe or change the input instead of retrying it verbatim. When the page observably changed and a fresh snapshot succeeded, `state.refs` contains up to eight new/changed actionable refs; those refs are immediately valid for later action targets. Refs are bounded observation citations rather than durable DOM handles: navigation, loader epoch mismatch, or any later non-cursor DOM mutation makes them fail closed with `stale_ref` and requires a fresh observation. Carriers without the trusted probe summary retain URL/epoch verification only. Mutating steps inside `dsh_browser_do` carry the same compact state in their per-step log rows.

| Tool | Parameters | Output | Guard | Notes |
| --- | --- | --- | --- | --- |
| `dsh_browser_execute` | `script` (required), `args?` | `{ ok, value? / exception? }` | ✅ | Legacy/debug page-JS escape hatch, not the primary path; prefer deterministic tools, `dsh_browser_do`, or `dsh_browser_code` helpers. Executes JS in the page; script starts with `return` or is treated as an expression; `args` arrive as `arguments[0..n]`. **Return values are limited to 50,000 characters**, and overflow states “truncated at 50,000 / actual N characters” (return a smaller expression for complete content). Gated by Settings “What the Agent can do → allow executing scripts in pages”; when off it is always refused (`BROWSER_EXECUTE_DISABLED`), and no tool can turn it on |
| `dsh_browser_click` | `target?` (css/text/xpath), `x?`, `y?` (either target or coordinates), `layoutEpoch?` | `{ clicked, ...effectReceipt }` | ✅ | Targeted click: locate by `target`, scroll to viewport center, then click center; actionability failures use stable classes (`not_found`, `not_visible`, `not_enabled`, `covered`, `ambiguous`) instead of silent mis-targeting. Viewport-coordinate click remains available for visual positioning  A supplied `layoutEpoch` must still match the page or the call is refused as stale. |
| `dsh_browser_input` | `fields?` or `target`+`value`, `mode?` (`replace`/`insert`/`append`/`key-events`/`clear`), `checked?`, `optionValue?`/`optionText?`/`optionIndex?`, `submit?`, `selectSuggestion?` | `{ fields[]? or method/mode/value, checked?, cleared?, text?, readbackVerified?, ...effectReceipt }` | ✅ | Single intent-level input contract. Use `fields` for a form batch or `target`+`value` for one field; `replace` is the default for a targeted field, `insert` enters at the caret/focus, `append` adds at the end, `key-events` is for autocomplete/key handlers, and `clear` empties a field or unchecks a control without requiring a value. Checkbox/radio state uses boolean `value` or `checked`; `<select>` matches string `value` by option value then visible text, or exactly one explicit matcher by `optionValue`/`optionText`/0-based `optionIndex`. Readback verification is returned when available |
| `dsh_browser_key` | `key` (required, enum) | `{ pressed, ...effectReceipt }` | ✅ | Presses a named key: Enter/Tab/Escape/Backspace/Delete/arrow keys/Home/End/PageUp/PageDown/Space |
| `dsh_browser_scroll` | `deltaX?`, `deltaY?`, `selector?`, `toTop?`, `toBottom?` | `{ scrolled, ...effectReceipt }` | ✅ | Scrolls the page: pixel delta / selector target / top / bottom |
| `dsh_browser_navigate` | `action` (required: `back`/`forward`/`refresh`) | `{ back?/forward?/refreshed?, ...effectReceipt }` | ✅ | Moves within page history or refreshes the current page; back/forward are no-ops without a matching history entry |
| `dsh_browser_file_grant` | `path` (required), `mime?` | `{ fileId, pathHash, name, size, sha256, uses, ...effectReceipt }` | ✅ | Grants one workspace file to this task for upload and returns an opaque handle plus integrity evidence; never exposes the local path, and the handle is task- and browser-session-scoped; open the target page before granting |
| `dsh_browser_upload` | `target` (required), `fileId?`, `path?`, `mime?` | `{ name?, size?, reason?, file?, ...effectReceipt }` | ✅ | Attaches one local file to an input/drop target. Prefer `fileId` from `dsh_browser_file_grant`; `path` is the compatibility form and is treated as a one-task implicit grant. `path` must be absolute and inside the task workspace after symlink resolution; only that file is read, oversized files are refused, and the change event is fired |
| `dsh_browser_get_value` | `target` (required) | `{ value?, checked?, selectedText? }` | – exempt | Reads an element's current value for post-action verification |
| `dsh_browser_scrape` | `item` (required), `fields` (required mapping), `timeoutMs?`, `required?`, `validate?`, `output?` | `{ count, items[] }` | – exempt | Structured extraction: container selector + field mapping (such as `{"title": "h3", "url": "a@href"}`); static CSS query, no arbitrary code, CSP-safe; waits for item appearance (default 5s). `required` names fields that must be non-empty in every item; `validate` maps fields to `string`/`number`/`boolean`/`url` expectations, returning coverage and the first validation errors without discarding partial extraction. **Result is compact JSON** (no indentation), with count first. `output=auto` writes large extractions as full JSON artifacts and keeps at most 20 items inline |

## Web references

After selecting text, an image, or a table in a page, `dsh_browser_reference_capture` stores it as an immutable snapshot; later use `reference_reveal` to return to the original page and highlight it. A reference id can be written as `dsh-browser-ref:<id>` (or `dsh-browser-ref:<id>/<partId>`) for citation in reply text. The settings panel's “Web references” lists the latest 10 and provides “Locate”.

| Tool | Parameters | Output | Guard | Notes |
| --- | --- | --- | --- | --- |
| `dsh_browser_reference_capture` | `allowPartial?`, `tableSelector?`, `excerptText?`, `comment?`, `selector?`, `ref?`, `region?`, `toDraft?` | `{ referenceId?, pageUrl?, title?, parts[], failures[], ...effectReceipt }` | – exempt | Captures the current selection: text stores original text and context (Text Quote), images store actual bytes (original image first, rasterized in-page fallback), tables store rows/columns/merges/headers/partial-selection structure. By default the whole group is refused on failure (`failures` identifies the failed part); only `allowPartial: true` submits successful parts. Without a selection, `excerptText` can register original text read by the assistant itself (two occurrences are ambiguous and refused). Recapturing the same region creates a new reference without changing old snapshots  A `selector`/`ref` element comment or a viewport `region` takes a clipped screenshot with the optional `comment` and queues it for the composer draft; `toDraft:true` does the same for a selection capture. |
| `dsh_browser_reference_reveal` | `referenceId` (required, prefix allowed), `partId?` | `{ status, pageUrl, currentUrl?, note?, parts[], ...effectReceipt }` | – exempt | Returns to a reference: verifies current page URL, locates and highlights text by Text Quote (original text + context, whitespace-folding fallback), or locates images/tables by source/alt/header. `status`: `revealed` / `ambiguous` (equal candidates, no guessing) / `missing` / `page-mismatch` (open saved pageUrl first) / `session-unavailable` (capturing browser closed). Without `partId`, locates the group's first part |
| `dsh_browser_reference_list` | `limit?` (default 20, max 100) | `{ references[] }` | – exempt | References saved by this task, newest first: id, page, time, one-line preview per part |

Reference data is stored in `$DSH_HOME/dsh-builtin-browser-host/references.jsonl`; image bytes are content-hashed under `reference-assets/` in the same directory (`<sha256>.bin` and `<sha256>.json`). Delivery records (draft handoff) are written to `reference-deliveries.jsonl` in the same directory.

**How references enter the conversation**: `BrowserReferenceDraftAdapter` is registered; `/reference/insert` freezes references into the persistent delivery queue and no longer returns `draft-adapter-unavailable`; actual draft writes are performed by the host `ui-browser-reference` client (polling → ordered append → asset binding → ACK).

| Route | Method | Notes |
| --- | --- | --- |
| `reference/list` `reference/get` | GET | List (summaries, newest first) and one detail (complete snapshot) |
| `reference/capture` `reference/reveal` `reference/insert` | POST | Capture, reveal, and enqueue into drafts; writes require same-origin + direct loopback |
| `reference/export` `reference/import` | GET / POST | Export jsonl/markdown/zip/markdown-zip; import accepts only this plugin's `format=zip` package |
| `reference/deliveries?sessionId=&since=` | GET | Clients poll their own session; **missing `sessionId` is always 400** and never returns other sessions' records |
| `reference/delivery/ack` `reference/delivery/remove` | POST | ACK is valid only after draft revision and all image assets are bound; remove writes a tombstone so late retries cannot resurrect |
| `reference/asset?key=&encoding=` | GET | Real image bytes (`base64` form returns JSON), used for card thumbnails and model image blocks |
| `reference/status` | GET | Diagnostics: which session this process recognizes, how many pages sidebar scan found, last failure reason |

The JSON diagnostics endpoints are `/dsh-builtin-browser/runtime-status`, `/dsh-builtin-browser/bridge-status` and `/dsh-builtin-browser/reference/status`; `/dsh-builtin-browser/status` is not a route.

Sidebar selection interaction here is separate from browser-extension connection settings; when an external browser is explicitly selected, actual tool capability depends on the carrier.

## Start-page shortcuts

Shared start-page shortcuts are written in the `browser-startpage` settings section; the sidebar UI and this API read/write the same data. A person can use “Add” on an empty tab's start page; callers without a sidebar (agent, scripts) use the tool below or the same-named HTTP API.

| Tool | Parameters | Output | Guard | Notes |
| --- | --- | --- | --- | --- |
| `dsh_browser_shortcuts` | `action` (required: `list`/`add`/`remove`), `title?`, `url?`, `id?` | `{ shortcuts[], changed, ...effectReceipt }` | – exempt | `list` reads; `add` appends one item (title required, address must be http(s), max 48, duplicate addresses rejected); `remove` deletes by id. Shares one list with the sidebar UI: entries added here appear in the next empty tab, and manually added entries can be read here |

Corresponding HTTP API (writes likewise require same-origin and direct loopback): `GET /dsh-builtin-browser/shortcuts`, `POST /dsh-builtin-browser/shortcuts/add`, `POST /dsh-builtin-browser/shortcuts/remove`. Concurrent writes retry by revision; each retry recomputes the edit against the latest list and does not overwrite another writer's change.

## Tabs and sessions

| Tool | Parameters | Output | Guard | Notes |
| --- | --- | --- | --- | --- |
| `dsh_browser_tabs` | `action` (required: `list`/`switch`/`close`), `tabId` (required for `switch`/`close`) | `{ tabs?/switched?/closed?, ...effectReceipt }` | mixed | `list` returns the current session's tabs (no `session` field; use `dsh_browser_session` for session identity) and remains read-only. `switch` activates a complete session tab handle. `close` closes one and activates the next when it was active; mutating actions are allowlist-constrained, and `tabId` is looked up only in this session, so stale ids do not close another task's tab |
| `dsh_browser_reset` | `scope?` (`'tabs'` default, or `'session'`) | `{ reset, ...effectReceipt }` | – exempt | `scope: 'tabs'` closes all this task's tabs and returns to one blank tab; `scope: 'session'` closes and rebuilds this task's whole browser session (recovery after crash/hang). Included in `READ_ONLY_TOOLS`: even a task restricted to empty must be able to reset, otherwise the allowlist becomes a trap |
| `dsh_browser_task_start` | `code` (required), `timeoutMs?`, `deliverables?` | `{ taskId, status }` | session | Starts a background browser worker cell with isolated retained session/tabs; optional required artifact paths fail completion closed when missing and every terminal state writes a partial-evidence deliverables manifest |
| `dsh_browser_task_status` | `taskId` (required) | `{ taskId, status, output, error, question, steers, artifacts, missingDeliverables, deliverableManifestPath }` | – exempt | Reads background worker status, output tail, question, error and deliverable evidence |
| `dsh_browser_task_steer` | `taskId`, `code` (required), `timeoutMs?` | `{ taskId, status, steers }` | session | Queues a follow-up worker cell after the current cell |
| `dsh_browser_task_stop` | `taskId` (required), `reason?` | `{ taskId, status, output, error, question, steers }` | session | Cancels a worker and prevents queued steers; browser tabs remain for inspection |
| `dsh_browser_task_question` | `question` (required) | `{ answer }` | – worker-only | Worker-side blocking question gate, callable only inside a worker cell through `tools.dsh_browser_task_question`; never exposed on the agent's tool surface |
| `dsh_browser_task_answer` | `taskId`, `answer` (required) | `{ taskId, status }` | session | Answers a worker question exposed by task_status |
| `dsh_browser_session` | – | `{ session, tabs[] }` | – | Shows this task's browser session and tabs |

## History and downloads

| Tool | Parameters | Output | Guard | Notes |
| --- | --- | --- | --- | --- |
| `dsh_browser_history` | `verbose?` | `{ entries[] }` | – | Operation log (oldest first), with seq/action/ok/params/result/error. **By default only the latest 20 entries render, without per-entry parameters** (you just sent those parameters), and the first line gives the total count so the tail is not mistaken for everything; pass `verbose: true` to see parameters. The complete returned `entries[]` is not count-limited |
| `dsh_browser_visited` | `limit` (default 30, max 200), `domain` (hostname contains), `query` (URL or title contains), `session` (filter by source session label) | `{ count, entries[] }` | – | **Persistent browsing history** (visited pages, newest first): stored next to cookies (`$DSH_HOME/dsh-builtin-browser-host/history.jsonl`), surviving browser close and DSH restart; default retention is 5000 entries or 90 days (`history.maxEntries` / `history.maxAgeDays` in settings can change it). Reopen an entry with `dsh_browser_open`; distinct from `dsh_browser_history` (in-session operation log that disappears with the session); recording can be disabled in Settings. Rendered **timestamps are minute-precision**, and session markers **print only on changes, with 8-character prefixes** |
| `dsh_browser_replay` | `seq` (required) | `{ replayed }` | ✅ | Replays a step by sequence number (navigate/execute/click/type/scroll/key) |
| `dsh_browser_download` | `url` (required), `savePath` (required) | `{ path, bytes?, sha256?, provenance? }` | ✅ | Downloads locally through the browser network path with session cookies (http(s) only; redirects stay on http(s); `savePath` must be absolute and inside `downloadDir` — default system Downloads directory, recognizing `Downloads`/`下载`/`下載` and `XDG_DOWNLOAD_DIR`; never overwrites existing files; max 256MB). Embedded and system-browser carriers use an isolated browser context; the desktop bridge uses Chromium's session network stack. Byte count and SHA-256 identify the committed file bytes; when the direct-network carrier verifies network bytes match that file, `provenance` reports mechanism, final response origin, status and redirect use; isolated-world carriers omit it. Executable/script extensions are refused unless enabled in Settings, and an optional extension allowlist can narrow accepted files. Gated by “allow downloading files to disk” (`BROWSER_DOWNLOAD_DISABLED`) |

## Login state and security

| Tool | Parameters | Output | Guard | Notes |
| --- | --- | --- | --- | --- |
| `dsh_browser_auth` | `action` (flush/restore/revoke, required), `credentialHandle?` | `{ credentialHandle?, cookieCount?, expiresAt?, restored?, revoked? }` | ✅ | Exports or restores session cookies through a short-lived in-memory opaque handle. Cookie names and values are not exposed in tool input or output. Handles do not survive a host restart; cross-restart sign-in persistence belongs to the browser profile. Reading and restoring require their respective permissions. |
| `dsh_browser_fill_saved_login` | – | `{ filled, fields[], submitted:false }` | ✅ | Fills the single saved login matching the active page exact origin after fresh human approval. Never lists accounts, returns passwords, or submits the form. Hidden unless `credentials.agentPasswordFill` is `confirm` and arbitrary JavaScript execution is off. |
| `dsh_browser_restrict` | `allowed?` | `{ restrictedTo[] }` | – | Sets action allowlist; empty list clears it; **only validates that names start with `dsh_browser_`** (wrong prefixes error; a misspelled but validly prefixed name such as `dsh_browser_typo` is accepted and effectively blocks that name, without an additional error); guards match by name, so exactly the listed names are allowed. **Soft guardrail** — the model can remove it itself and it is not a security boundary |

## Screenshots

| Tool | Parameters | Output | Guard | Notes |
| --- | --- | --- | --- | --- |
| `dsh_browser_screenshot` | `fullPage?`, `savePath?`, `format?` (png/jpeg), `quality?`, `maxWidth?`, `maxHeight?` | `{ dataUrl, path?, width?, height?, viewportWidth?, viewportHeight?, coordinateScale? }` | – | PNG by default; carriers without JPEG support may return PNG. Full-page screenshots depend on the compositing environment. `savePath` follows download-directory restrictions and never overwrites existing files.  `width`/`height` are bitmap pixels. When the capture is capped (max 1280x960), compare them with `viewportWidth`/`viewportHeight` (CSS pixels) and multiply screenshot pixel coordinates by `coordinateScale.x`/`.y` for `dsh_browser_click` x/y. Annotated element x/y values are already CSS coordinates. |

## Common combinations

**Research a website**
```
dsh_browser_open https://site → dsh_browser_wait(url=...) → dsh_browser_content format=markdown → dsh_browser_snapshot → browse page by page
```

**Sign in and download a file**
```
open site → dsh_browser_request_takeover(reason=sign-in) → verify signed in → dsh_browser_download(url, savePath)
```

**Fill a form (React/Vue page)**
```
dsh_browser_snapshot → dsh_browser_input(fields=[{name:'email',value:'a@b.c'},{label:'Notes',value:'test content'}], submit=true)
```

**Recover from a mistake**
```
dsh_browser_reset(scope: 'session') → dsh_browser_open(start again)
```

**Encounter a CAPTCHA**
```
dsh_browser_challenge → dsh_browser_request_takeover → verify page state after the user finishes
```

### `dsh_browser_web_fetch` / `dsh_browser_web_fetch_batch`
Browser-outside GET-only public fetch without browser cookies. Use for static pages/public APIs; prefer it over generic host fetch when the result must become auditable workspace evidence. Supports text/markdown/json/artifact output, embedded PDF text extraction with page markers and scanned/encrypted artifact fallback, deterministic JSON schema projections, bounded streaming bytes, manual redirect evidence, explicit byte ranges, opt-in short-lived per-task result caching, hashes and private-network refusal. Each redirect hop connects through the exact DNS answers vetted for that hop, so DNS rebinding cannot substitute a different peer after validation. The optional operator-only `webFetchProxyUrl` setting routes this lane through a static HTTP/HTTPS egress proxy; proxy credentials in the URL are rejected, the proxy host is DNS-pinned, and final origin resolution is explicitly delegated to that trusted proxy. Raw artifacts are evidence inputs, not finished deliverables. `web_fetch_batch` fetches up to 25 independent URLs in parallel and returns per-URL `error`/`errorClass`/`errorCode` rows in place; single-fetch failures carry stable `BROWSER_WEB_FETCH_*` error codes. Prefer `dsh_browser_fetch_json` only when the page origin/login state is required.

### `dsh_browser_network_request`
Read one numbered network row printed by `dsh_browser_network`. Supports summary/request-headers/request-body/response-headers/response-body parts. Headers and bodies exist only when `captureBodies:true` was enabled before the request; secrets are redacted, inline bodies are bounded previews, and larger captured bodies are written as workspace artifacts with explicit truncation evidence; read workspace artifacts with the host's file reading tools. `dsh_browser_network` supports substring or regex filtering, source-kind filtering, failure-only rows, HAR-like evidence, and `includeStatic:true` for successful resource rows.
