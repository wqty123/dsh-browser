# Why a shared real browser

Web tasks often require a person to verify results, take over sign-in, or approve an operation at a critical moment. Scraping alone cannot complete those interactions; starting another browser in the background is interactive but hides the real operation from the user.

The plugin prefers the DSH sidebar for pages the person explicitly asked to see. On Desktop hosts that support native driving, the Agent and the user operate the same visible page. Background extraction uses the plugin-owned automation carrier without taking over the screen; when a page reaches sign-in or human verification, exactly that page can be escalated for takeover. Switching conversations does not lend one task's browser to another task. References preserve source and selected content, so the user can see which original passage the Agent cited rather than receiving only a link.

This design makes two tradeoffs:

- **Presentation intent is separate from the carrier.** `visible` is for explicit human display, `background` is for automation, and takeover is the escalation path between them. Unsupported capabilities fail explicitly; Web chooses isolated browsing and references and cannot impersonate native Desktop. When an external browser is required, the user selects it explicitly.
- **Task ownership and login state are separate.** Tabs and operation records are isolated by task, while site sessions on the same carrier can be shared by `DSH_HOME`; use a separate DSH instance or browser profile when independent sign-in is required.

Human verification belongs to the human. See also [Compatibility and boundaries](limitations.md).
