# Release bundle fixtures

The `.js.gz` files contain complete, losslessly compressed source-build bundles
for rc.3 (this directory) and rc.5 (`rc5/`), plus the embedded Windows Desktop
artifacts for 0.3.0-rc.1 (`v030-rc1/`) and 0.3.0-rc.2 (`v030-rc2/`). Keeping generated bundles compressed
avoids overwhelming source review with generated JavaScript. Tests decompress
them in memory; all runtime-patch, migration, rollback and exact-restore assertions
still compare the complete bundles.

`manifest.json` records each uncompressed file's byte length and SHA-256. The
fixture-integrity test checks every entry. To inspect a bundle, use `gzip -dc
main.before.js.gz`, or Node's `zlib.gunzipSync`.

The 0.3.0-rc.1 fixtures come from `resources/app.asar` in the stable Windows
installer `https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.1-win-x64.exe`
(SHA-512 `uHDwdrAlSFAOWN6ZL7r7wxlxheD09/08gfqX7Z2buo376X1mw9QrJvO29unMXWhmPHyQMAQ8CWmSRbxbox4E2g==`),
and the 0.3.0-rc.2 fixtures from `deepseek-harness-0.3.0-rc.2-win-x64.exe` at the same location
(SHA-512 `NZ65rWC/sdicOeSLc57jshUH9ELEtakAJBkWCgR9IoEXKX/8ovks6DuJlNZ7UOp+ASKtGMRp5a4mC5FLKUQISw==`).
The sidebar fixture is the Desktop-embedded package artifact, not the separate npm tarball.

These fixtures are test-only and are not published. The independent
`tools/check-host-patch-source.mjs` comparator checks runtime output against actual
release source builds, not these fixtures.
