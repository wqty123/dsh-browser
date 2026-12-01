# OS keychain release verification

The credential vault must be verified on real desktop hosts before each release that changes key protection. VM-only Linux coverage does not prove macOS Keychain, Windows DPAPI, Electron `safeStorage`, or a desktop Linux Secret Service session. When run outside Electron, the tool locates the plugin-managed bare Electron runtime and reruns its safeStorage probe inside a real Electron main process; it does not mistake `ELECTRON_RUN_AS_NODE` for Electron safeStorage support. Its output names the probe identity. A bare-Electron pass proves host keychain availability for the plugin-managed runtime, but it is not packaged-application Keychain ACL evidence: macOS release verification must also inspect the credential-vault protection diagnostics inside the real packaged Desktop app and record the backend shown there.

Run after `npm run build` on each host:

```sh
node tools/verify-keychain-host.mjs --require-os
```

Use `--json` when attaching machine-readable evidence to a release. The probe round-trips random throwaway bytes only and deletes its temporary Linux Secret Service entry; it never reads or prints a vault password.

| Host matrix | Required result |
| --- | --- |
| Windows Desktop, packaged Electron | `windows-dpapi` or `electron-safe-storage` available |
| macOS Desktop, packaged Electron | CLI host probe passes, and the in-app vault diagnostics show `macos-keychain` / `electron-safe-storage` |
| Linux Desktop with GNOME Keyring or KWallet | `linux-secret-service` or `electron-safe-storage` available |
| Linux headless / no Secret Service | may fail `--require-os`; documented file-key fallback diagnostics must appear |

If a backend is unavailable on a supported desktop host, do not treat unit tests as sufficient evidence. Either fix the host integration or document the exact platform limitation and the file-key risk shown to the user.
