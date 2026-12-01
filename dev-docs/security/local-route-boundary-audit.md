# Local HTTP/WebSocket boundary audit

Every plugin HTTP route is registered with host authentication (`auth: 'required'`) plus the plugin's signed-session or pairing wrapper. Browser-originated writes additionally enforce `sameOrigin`; writes that alter machine-wide state, reveal secrets, or affect forensic evidence must also be direct loopback and reject forwarded peers.

| Surface | Boundary | Negative evidence |
| --- | --- | --- |
| Credential vault | host auth + same-origin + direct loopback | `credential-vault-route` tests reject forwarded callers and cross-origin writes |
| Cookie status | host auth + same-origin + direct loopback | `cookie-status.test.mjs` rejects invalid origins and forwarded callers |
| Runtime provision / extension install | host auth + write origin + direct loopback | `runtime-route.test.mjs`, `authenticated-route.test.mjs` |
| Host/bridge maintenance | host auth + write origin + direct loopback | `maintenance-route.test.mjs` |
| Reference capture/reveal/insert/import/delivery writes | host auth + write origin + direct loopback | `browser-reference-route.test.mjs` |
| Audit enable/disable/clear | host auth + write origin + direct loopback | `audit-events.test.mjs` |
| Settings writes | host auth + write origin; remote paired operators may configure their own session machine | settings route tests; high-risk execute remains off by default |
| Start-page shortcuts | host auth + write origin; low-risk user customization | `shortcuts-route` coverage |
| Preview frame/session reads | pairing admission + read origin; read-only | preview pairing/read-only tests |
| Guest proxy | isolated fetch policy, private/loopback targets refused, no DSH cookies forwarded | `guest-route` and DNS-rebinding tests |

Loopback TCP/WebSocket bridges use ephemeral loopback listeners and per-child tokens. A token failure is a hard rejection rather than a downgrade. This audit must be revisited whenever a route is added; machine-changing routes do not rely on Origin alone.
