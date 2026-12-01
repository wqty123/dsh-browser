/** Static Browser tab type and guide declaration. */
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { GuideArtworkBrowser } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SIDEBAR_BROWSER_LOCALE_NS } from './locales.ts'

/** Browser tab kind. */
export const BROWSER_KIND = 'browser'

/**
 * Plugin-owned Browser implementation identity and keyed Slot dispatch key.
 * Distinct from DSH's built-in `@deepseek-ai/dsh-client-ui-sidebar-browser` so both
 * can coexist when a user profile re-enables the built-in row (issue #107).
 */
export const BROWSER_ID = 'dsh-builtin-browser'

/** Build the Browser type with locale-live copy. */
export function browserDefinition(t: TranslateNS<typeof SIDEBAR_BROWSER_LOCALE_NS>): SidebarRightTabDefinition {
  return {
    id: BROWSER_ID,
    kind: BROWSER_KIND,
    // Every explicit open creates a new tab: the sidebar “Browser” button/guide entry must open a new tab
    // even when a page already exists, rather than jumping the user back to the old page (reported in real use).
    // In-page navigation (address bar, search results, navigation inside the current tab) uses `loadUrl` to
    // replace in place and does not open another tab.
    multiple: true,
    // Extension band natively takes over DSH's `builtin` `browser` kind without throwing,
    // and cleanly yields back to the built-in implementation if this plugin is removed.
    priority: 'extension',
    title: () => t('type.label'),
    guide: [{
      id: 'new', commandId: 'browser.new' as ShortcutCommandId, order: 30, title: () => t('guide.title'),
      description: () => t('guide.description'), icon: GuideArtworkBrowser,
    }],
  }
}
