import { createRoot } from 'react-dom/client'
import { BrowserBody, type BrowserBodyProps } from '../../src/client/view/BrowserBody.tsx'
import { emptyBrowserFrame } from '../../src/client/browser/BrowserFrame.ts'
import { en } from '../../src/client/locales.ts'

const url = 'https://httpbin.org/forms/post'
const tab = { id: 'chrome-test', signal: new AbortController().signal, visible: true,
  navigation: { params: { url }, revision: 1 }, actions: { bindCommands: () => () => {} } }
const noop = () => {}
const props = {
  sessionId: 'chrome-owner', useTabInfo: () => ({ tab }), useContextMenu: () => ({ getTriggerProps: () => ({}) }),
  useStore: () => undefined, useStartPage: () => ({ status: 'ready', engines: [], shortcuts: [] }),
  useBrowserState: () => ({ frame: { ...emptyBrowserFrame(), target: { kind: 'https', url }, loading: true, address: 'observed' } }),
  currentPage: () => ({ guestId: 'chrome-page', url }), bindAddressFocus: () => noop,
  mount: () => noop, loadUrl: noop, reload: noop, stop: noop, stopFind: noop, setZoom: noop,
  chromeCapabilities: () => ({ stop: true, find: true, zoom: true, mobileLayout: true }),
  findInPage: async () => ({ active: 1, matches: 2 }), shortcuts: {}, engines: {},
  t: (key: keyof typeof en) => en[key],
}
createRoot(document.getElementById('sidebar')!).render(<BrowserBody {...props as unknown as BrowserBodyProps} />)
