# Release bundle fixtures

The `.js.gz` files contain complete, losslessly compressed source-build bundles
for rc.3 (this directory) and rc.5 (`rc5/`), plus the embedded Windows Desktop
artifacts for 0.3.0-rc.1 through 0.3.0-rc.5 (`v030-rc1/` … `v030-rc5/`), 0.4.0-alpha.1 (`v040-alpha1/`), 0.4.0-rc.1 (`v040-rc1/`), 0.4.0-rc.2 (`v040-rc2/`) and 0.4.1-alpha.1 (`v041-alpha1/`). Keeping generated bundles compressed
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
The 0.3.0-rc.3 and 0.3.0-rc.4 fixtures come from the same location
(SHA-512 `opX24EjsIhQxqQ1itNY2ICHNgUv4G1HCIW4IghYnkUYDsqrClusLOLfJeFDLTR2t7r0Gj8QrEhuNiUVScV0WkA==`
and `v17xQYa8xEJT+McY7D4PJmrMO/Rz+R2h447gAtECY1OVO8AWh10tzFqEKc9I43Xhi7uU5r9MXpazyGZEAhls2A==`).
The 0.3.0-rc.5 fixtures come from the installed Windows Desktop `resources/app.asar` (Desktop `0.3.0-rc.5`); its embedded sidebar client and preload bundles are byte-identical to rc.4, and `main.js` differs only in the embedded version string.
The sidebar fixture is the Desktop-embedded package artifact, not the separate npm tarball.
The 0.4.0-alpha.1 fixtures come from the official Windows installer `deepseek-harness-0.4.0-alpha.1-win-x64.exe` (313015320 bytes, SHA-256 `22f5e2bba7cfb66138c731dcbe562c17058a3f6a91b8bfa5953fb06479e8d06d`), `resources/app.asar`; the npm Web sidebar client equals the Desktop client after normalizing its CSS-module build prefixes.

The 0.4.0-rc.1 fixtures come from the official Windows installer `deepseek-harness-0.4.0-rc.1-win-x64.exe` (313304568 bytes, SHA-256 `7c958eaca7f116af43b3a22cfefa0f432dbddcbb7db39c7ac277cfe906792a24`, valid Authenticode signature from Hangzhou DeepSeek Artificial Intelligence Co., Ltd.). `resources/app.asar` carries sidebar `lib/client.js` (150300 bytes), Desktop `lib/main.js` (1108952 bytes) and `lib/preload-app.cjs` (171673 bytes); these official before-bundles are kept in `v040-rc1/`, and the after-bundles are exactly the specification’s patch output.

The 0.4.0-rc.2 fixtures come from the official Windows installer `deepseek-harness-0.4.0-rc.2-win-x64.exe` (313306880 bytes, SHA-256 `59ef176c0375c5527088efef75194fc6426e96b679c2b5e5ed1639406bdd9065`, valid Authenticode signature from Hangzhou DeepSeek Artificial Intelligence Co., Ltd.). `resources/app.asar` carries sidebar `lib/client.js` (150473 bytes), Desktop `lib/main.js` (1108952 bytes) and `lib/preload-app.cjs` (171673 bytes); these official before-bundles are kept in `v040-rc2/`, and the after-bundles are exactly the specification’s patch output.

The 0.4.1-alpha.1 fixtures come from the official Windows installer `deepseek-harness-0.4.1-alpha.1-win-x64.exe` (313638304 bytes, SHA-256 `2edc076601cde46588ee3ddee66a95a4ffee922c6024e30209a08cfb4434fc61`, valid Authenticode signature from Hangzhou DeepSeek Artificial Intelligence Co., Ltd.). `resources/app.asar` carries sidebar `lib/client.js` (150473 bytes, byte-identical to rc.2), Desktop `lib/main.js` (1111481 bytes) and `lib/preload-app.cjs` (171673 bytes); these official before-bundles are kept in `v041-alpha1/`, and the after-bundles are exactly the specification’s patch output.

These fixtures are test-only and are not published. The independent
`tools/check-host-patch-source.mjs` comparator checks runtime output against actual
release source builds, not these fixtures.