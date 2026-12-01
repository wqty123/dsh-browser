# Sidebar credential vault and one-click fill MVP security design

## 1. Goals and non-goals

### MVP goals

1. Manage account credentials in the settings page: add, edit, delete, and view site/username.
2. Never write passwords to disk in plaintext; model context, logs, diagnostic exports, and ordinary settings files must never touch plaintext passwords.
3. Provide one-click fill in the sidebar browser: after the user selects a matching account on the current login page, the browser fills username and password into the form.
4. Prefer cookies: when valid cookies already keep the user signed in, do not prompt for password fill; account credentials are needed only when cookies are missing, expired, or invalid.
5. Provide cookie sign-in diagnostics distinguishing “no cookie”, “cookie expired”, “cookie exists but the site rejects it”, “site does not use cookie sign-in”, and “not shared across carriers”.
6. After a Web sidebar login form is submitted, offer “save password / not now”; write to the vault only when the user explicitly clicks save.

### MVP non-goals

- No browser-level sync, no Edge/Chrome password import, and no reading of system-browser encrypted databases.
- The Agent cannot directly read plaintext passwords.
- No unconfirmed automatic filling; password filling must be triggered by a user click.
- No promise to autofill phishing sites, lookalike domains, or third-party login pages embedded in iframes.
- Do not forcibly merge cookies across Web panel, Desktop native sidebar, and external Chrome/Edge; cross-carrier login-state migration is a separate capability.
- Automatic-save capture in the Desktop native sidebar is outside this MVP.

## 2. Current foundation and gaps

The repository already has:

- `dsh_browser_fill`: a general batch form-fill tool, but callers must provide field values; it is not a password manager.
- `dsh_browser_auth`: exports/restores cookies; exported material is itself a live credential and must not enter logs or model context.
- Sidebar session-cookie persistence: saved and restored under `DSH_HOME`; workspaces in the same home share sign-in state.
- `cookies.persist`: controls login-state retention for external-browser/plugin profiles.
- The Desktop native sidebar client can already execute bounded CDP `Runtime.evaluate` on the current page through `DesktopNativeViews.command()`.
- The Web iframe guest already has a `postMessage` command protocol for references, summaries, history, and related operations.

Gaps:

- No account credential metadata model.
- No encrypted password vault.
- No settings-page management UI.
- No user entry point in browser chrome to trigger filling.
- No unified decision for “is the current page signed in / can it be filled”.
- Missing user-facing diagnostic decomposition when cookie persistence fails.

## 3. Core security boundaries

### 3.1 Identity and authorization

- Settings-page reads/writes of the vault must use host-authenticated routes, following the settings route's same-origin + loopback rules.
- A browser page itself cannot read the vault; it can only receive one fill result.
- Fill must be triggered by a human click in browser chrome. Web pages cannot request passwords on their own.

### 3.2 Minimum plaintext-password lifetime

Plaintext passwords may exist only in:

1. Client memory while the user enters/edits a password in the settings page.
2. Very short-lived server memory after the vault route decrypts it.
3. A one-time payload used to execute the fill script after the user clicks fill.
4. Candidate passwords produced when a Web guest submits a login form: they pass only through a one-time guest→chrome message and short-lived chrome memory, are written to the vault after user confirmation, and are discarded when ignored, replaced, or timed out.

Plaintext passwords must never appear in:

- `settings.json`.
- Tool output, logs, diagnostics, audit events, or CompatReport.
- Model-visible context.
- URLs, persistent postMessage queues, localStorage, sessionStorage, or cookies.

### 3.3 Agent boundary

The MVP exposes no `dsh_browser_*` tool that reads passwords. If Agent automatic sign-in is added later, it may use only an opaque credential handle:

```text
dsh_browser_fill_saved_login({ credentialId, confirm? })
```

Output may only be `{ filled: true, fields }` or an error; it must not return username/password. That tool is outside this MVP.

## 4. Data model

### 4.1 Vault entry

```ts
interface CredentialEntryMeta {
  id: string                 // opaque random id
  origin: string             // canonical scheme://host[:port]
  username: string
  createdAt: string
  updatedAt: string
  lastUsedAt?: string
  note?: string              // passwords are not allowed here
}
```

Internally stored entries additionally carry the encrypted secret:

```ts
interface StoredCredentialEntry extends CredentialEntryMeta {
  secret: {
    alg: 'A256GCM'
    iv: string                 // base64
    tag: string                // base64
    data: string               // base64 ciphertext of password utf8
  }
}
```

### 4.2 Vault file

Location:

```text
<DSH_HOME>/dsh-builtin-browser-host/credential-vault.json
```

Constraints:

- File permissions should be `0600` where possible, directory `0700`.
- Atomic writes: temporary file + rename; failures retain the old complete version.
- Versioned schema: `dsh.browser.credential-vault/v1`.
- Entries validate independently: bad entries are skipped and recorded in diagnostics instead of making the whole vault unreadable.

### 4.3 Master key and protection backends

Passwords use AES-GCM with a key derived from a random 256-bit master key. The master key does not appear directly in vault JSON.

MVP backend order:

1. **Windows DPAPI**: when available, protect the master key with CurrentUser scope. Encryption/decryption passes base64 through PowerShell standard input/output and never places secrets in command lines.
2. **file-key fallback**: generate a random master key and store it beside the vault as `credential-vault.key` with `0600` permissions. This is not an OS keychain; it only ensures passwords are not plaintext on disk and cannot defend an attacker who can already read the same OS user's files.
3. Later extensions: macOS Keychain, Linux Secret Service, Electron safeStorage.

This split is deliberate: the MVP obtains near-system-level protection on Windows while remaining cross-platform; fallback limitations must be explicit in the settings UI and documentation.

## 5. Fill flow

### 5.1 User-triggered flow

1. Browser chrome inspects the current target URL.
2. The frontend requests `GET /dsh-builtin-browser/credentials?origin=<origin>`.
3. The server returns only metadata, never passwords.
4. When entries match, the toolbar shows a “fill login” button/menu.
5. The user clicks a specific account.
6. The frontend requests `POST /dsh-builtin-browser/credentials/use`.
7. The server decrypts that entry's password and updates `lastUsedAt`.
8. The frontend sends username/password once to the current carrier's fill executor.
9. The executor finds the login form and fills it; the payload is then discarded.

### 5.2 Strict origin matching

The match key is canonical origin:

```text
scheme + host + port
```

Rules:

- By default only exactly the same origin matches.
- `https://example.com` does not match `https://login.example.com`.
- `https://example.com` does not match `http://example.com`.
- Non-default ports participate in matching.
- A user-confirmed same-site policy may be added later, but not in the MVP.

### 5.3 Page fill executor

Fill-script semantics:

- Prefer the form containing `input[type=password]`.
- Username candidates: inputs with `autocomplete=username/email` or name/id/placeholder containing user/email/account/login.
- Password candidates: `type=password`.
- Use native setters and dispatch `input`/`change` for React/Vue compatibility.
- Never submit automatically; MVP one-click fill means filling, not automatic sign-in submission.
- Return filled field count and failure reasons, never secret values.

Carrier implementations:

- **Desktop native sidebar**: reuse `NativeViewPage`'s `Runtime.evaluate` channel.
- **Web iframe guest**: extend the guest `postMessage` command protocol with an `autofill` operation; guest runtime executes filling inside the page and acknowledges.
- **External Chrome/Edge**: plugin-vault filling is not implemented in the MVP; users should prefer the browser's own password manager.

## 6. Settings-page management

Add an “account passwords” section to settings:

- Entry list: origin, username, updatedAt/lastUsedAt.
- Add: origin, username, password, note.
- Edit: username/note; blank password means unchanged, filled password means replace.
- Delete: requires user confirmation.
- Plaintext passwords are never displayed; the MVP has no “show password”.

The settings page receives only metadata; plaintext is POSTed to the server only when saving a new/changed password. Local state is discarded immediately after the edit box is cleared.

## 7. Cookie sign-in diagnostics

Cookie sign-in and the password vault are separate mechanisms:

- Cookies are session credentials after sign-in completes.
- Passwords are credentials for re-establishing a session.

If cookies are valid, the browser should automatically enter the signed-in state. Diagnostics must answer:

| Diagnosis | Meaning | User action |
| --- | --- | --- |
| `cookie-none` | Current carrier/profile has no cookie for the site | Sign in with a password or confirm whether carrier/profile changed |
| `cookie-expired` | Has an expiry time and is expired | Sign in again |
| `cookie-present` | Cookie exists; whether it is valid is for the site to decide | If still signed out, check site risk control/device binding/server-side session invalidation |
| `site-not-cookie` | Site primarily uses localStorage/token rather than cookies | Restoring cookies alone is insufficient; site storage or a new sign-in is needed |
| `carrier-mismatch` | Cookie is in another carrier/profile | Switch back to the original carrier, or explicitly migrate/sign in again |
| `restore-error` | Cookie restore file is corrupt or entries are invalid | Inspect diagnostics and sign in again when necessary |

The MVP first implements a read-only diagnostic helper: inspect visible cookie persistence for the entered address's site host without exporting cookie values. It does not prove “definitely signed in”; it only proves whether the browser should send cookies to that site.

Current implementation boundary: `GET /dsh-builtin-browser/cookie-status?origin=<origin>` covers Web sidebar guest cookies only (cookies are not port-scoped under browser rules), and returns only status, counts, and nearest expiry; it returns neither cookie names nor values. `cookie-present` means at least one unexpired cookie exists in the site scope, while `matching` is the count that would be sent with the checked root address. Desktop native sidebar, Chrome, Edge, and Electron profiles use their own browser stores, so this result cannot directly prove cross-carrier state.

## 8. Failure and abuse protection

- Fill failure must not fall back to putting passwords into error messages.
- A missing/unreadable vault appears as an empty vault, but write operations must explicitly fail.
- Corrupt vault JSON is preserved as `.bak` and never overwritten.
- Every fill requires a user click; page scripts cannot trigger the route.
- Never autofill password fields inside cross-origin iframes; the MVP fills only the top document.
- The `file-key` fallback's protection boundary must be stated in UI/docs.

## 9. Test requirements

### Unit tests

1. Vault round trip: after adding, decryption can fill; the file contains no plaintext password.
2. AES-GCM decryption fails after tampering with any ciphertext/tag.
3. A bad vault does not overwrite the old file; bad entries are skipped independently.
4. Origin canonicalization: scheme, host case, default port, explicit port.
5. Fill script: fills username/password; React-style setter; no submit.
6. Route admission: cross-origin, Origin null, and non-loopback writes are refused.
7. Metadata list contains no secret fields.

### Integration tests

1. Web iframe guest `autofill` postMessage round trip.
2. Desktop native `Runtime.evaluate` executor verifiable with fake nativeViews.
3. Settings add/delete/edit sends the secret once and never exposes it in later GETs.
4. Cookie diagnostics never output cookie values.

## 10. Implementation breakdown

### PR 1: vault core and route

- `credential-vault.ts`
- `credential-vault-route.ts`
- host route registration
- vault/route unit tests

### PR 2: settings management UI

- `CredentialsSettings` React component
- locale strings
- GET/POST/DELETE client calls
- UI tests/type checks

### PR 3: sidebar one-click fill

- browser toolbar entry
- native executor
- Web iframe guest autofill operation
- unit and fake integration tests

### PR 4: cookie sign-in diagnostics

- origin-scoped cookie status helper
- settings or diagnostic entry display
- tests proving cookie values are not output

These PRs can merge in dependency order, but the MVP can also be implemented on one feature branch and split later.
