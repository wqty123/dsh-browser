/** Assemble iframe navigation and presentation without platform branches in consumers. */
import type { BrowserPage, BrowserPageOptions } from './browser/BrowserPage.ts'
import { IframeImpl } from './browser/IframeImpl.ts'
import { IframePresentation } from './view/IframePresentation.ts'
import { captureReferenceIntent } from './reference-intents.ts'
import { announceBrowserPopup } from './browser/chrome-events.ts'

/**
 * Assemble an idle iframe provider and its DOM presentation.
 * @param options - saved navigation and callbacks.
 * @returns the Web page's navigation and presentation objects.
 */
export function createIframePage(options: BrowserPageOptions, sessionId?: string,
  capture: (intent: object, owner?: string) => Promise<void> = (intent, owner) => captureReferenceIntent(intent, owner ?? '')): BrowserPage {
  const presentation = new IframePresentation({
    loaded: (revision) => { frame.handleLoaded(revision) },
    observed: (revision, observedUrl) => { frame.handleObserved(revision, observedUrl) },
    reference: (intent: object) => capture(intent, sessionId),
    // The Web sidebar owns one iframe. Refuse target=_blank explicitly: allowing it to
    // look like a successful open would create a second DOM page the automation hub
    // cannot address and the tool would keep reporting a single tab.
    childRequested: url => {
      announceBrowserPopup({ tabId: options.tabId, url })
      frame.handleCapabilityFailure('BROWSER_TAB_UNSUPPORTED: the Web sidebar has one browsing tab; target="_blank" was blocked. Open the URL in this tab without newTab, or use the Desktop sidebar for multiple tabs.')
    },
    popupRequested: url => { announceBrowserPopup({ tabId: options.tabId, url }) },
    capabilityFailed: description => { frame.handleCapabilityFailure(description) },
    guestReady: (revision, pageId) => { frame.handleGuestReady(revision, pageId) },
    guestPending: () => { frame.handleGuestPending() },
    guestFailed: (revision, description) => { frame.handleGuestFailed(revision, description) },
    failed: (revision) => { frame.handleLoadFailed(revision) },
    remounted: () => { frame.reload() },
  }, sessionId)
  const frame = new IframeImpl(options, presentation)
  return { frame, presentation }
}
