# Locating things

- Prefer refs over CSS. `dsh_browser_snapshot` and `dsh_browser_a11y` print a ref for every
  actionable element (`e3`, `e12`, ...); pass it back as `target: {"ref": 3}` on the next action.
- Refs belong to the snapshot that produced them. Navigation or DOM mutation invalidates them —
  when an action returns `state.refs`, those fresh refs are the ones to reuse; after a `stale_ref`
  error, capture a new snapshot/a11y instead of retrying the old number.
- Prefer roles and names (`dsh_browser_a11y`) over CSS when the page is a normal app: a label
  survives a re-render, a generated class does not.
- `dsh_browser_find` searches the accessibility tree by text or regex and returns matching nodes
  **with refs** — use those refs directly as action targets. Never click the coordinates it
  prints; they are secondary visual evidence for a vision pass, not a targeting path.
- Text targets match visible accessible text (including aria-label and descendant label text).
  Several visible logical matches are refused instead of guessed; pass `index` explicitly or
  narrow with CSS. On large pages use `dsh_browser_a11y` with `selector` to inspect only the
  relevant region.
- An element inside a same-origin iframe or open shadow root is reachable through the same ref —
  the snapshot already traverses into it. A cross-origin frame is a wall: report it instead of
  guessing coordinates at random.
