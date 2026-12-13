/**
 * Structured-scrape request/result types, including virtualized-list scroll collection.
 * @module dsh-browser/browser/scrape-types
 */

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
  /** Virtualized/infinite-scroll collection: scroll and deduplicate until the list end. */
  readonly scrollCollect?: BrowserScrapeScrollCollect
}

/** Incremental scroll-and-deduplicate collection options for virtualized lists. */
export interface BrowserScrapeScrollCollect {
  /** Stop after collecting this many unique items. Default unlimited (capped at 5000). */
  readonly maxItems?: number
  /** Stop after this many scroll steps. Default 40. */
  readonly maxScrolls?: number
  /** CSS selector of the scrollable container; default the document/window. */
  readonly container?: string
  /** Field name(s) identifying an item for deduplication; default the canonical JSON of all fields. */
  readonly dedupeBy?: string | readonly string[]
  /** Settle wait after each scroll for virtualizer/network hydration in ms. Default 250. */
  readonly settleMs?: number
}

/** Structured extraction result. */
export interface BrowserScrapeResult {
  /** Number of items extracted in this window. */
  readonly count: number
  /** Number of item containers that matched before offset/limit. */
  readonly total?: number
  /** One object per item; missing fields are null. */
  readonly items: readonly Record<string, string | null>[]
  /** Scroll steps performed (scrollCollect only). */
  readonly scrollsPerformed?: number
  /** Whether collection stopped because the scroll position stopped advancing (scrollCollect only). */
  readonly reachedEnd?: boolean
  /** Duplicate items dropped during collection (scrollCollect only). */
  readonly deduplicatedCount?: number
}
