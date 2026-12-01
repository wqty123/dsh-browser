# Sidebar child-tab contract

A child tab belongs to the conversation that initiated it. It must not open a separate system window, and replacing the opener's page must not be passed off as a child tab.

| Carrier | Behavior |
| --- | --- |
| Desktop supporting `childTabs` protocol 2 | Uses the host to adopt the Chromium-created native child page into the same sidebar, preserving opener, named-target reuse, form submission, and close semantics as constrained by browser same-origin rules. |
| Older Desktop bridge | Supports only the URL-dispatch contract. It does not promise real child pages, window handles, or cross-window messaging. |
| Web isolated page | Ordinary new-tab links and supported GET forms enter a new tab in the owning sidebar; explicit `noopener` `window.open` returns `null`. Requests requiring opener report a capability limitation and do not navigate the original page. Ordinary `_self` still navigates the current page. |

On Desktop, the host verifies the parent tab lease and sidebar slot before adopting the native child page; it does not navigate again from the URL. Closing a child page removes only its tab; after session destruction or lease expiry, further requests from it are not accepted. Without protocol 2, opener-dependent requests must not be degraded to URL dispatch and then reported as successful.

Web messages must come from the currently registered isolated iframe and current load identity. If the parent side has not established a channel yet, scripted page opening reports `sidebar-tab-owner-not-ready`; non-HTTP(S) child-tab targets are not handed to sidebar dispatch.
