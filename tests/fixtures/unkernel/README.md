# unkernel fixture spike

WP31 is intentionally opt-in. The plugin has no runtime or published dependency on unkernel, and this directory does not vendor the roughly 12 MB kernel wasm or distro images.

Validated spike result: on Node 24 with `unkernel@0.3.0-261130-3ef745b`, the base Alpine fixture booted Linux 7.3.4 aarch64, executed commands successfully, passed a file in both directions through a 9p `MemoryFs` mount, and served an HTTP response through a guest `nc` server that `vm.fetch()` read as status 200 with the expected body.

Value: useful as an isolated Linux-protocol/file/HTTP test fixture when a test needs real guest semantics rather than a browser or host mock.

Cost / boundary: Node 24+, an npm package install outside plugin runtime dependencies, a one-time Alpine image download, GPL-licensed kernel/package components, and startup cost. Keep it as an opt-in development fixture only; do not ship it in the plugin bundle or make CI depend on it.

Run manually from a workspace that has the fixture package installed:

```sh
npm install --no-save unkernel@0.3.0-261130-3ef745b
UNKERNEL_FIXTURE=1 node --test tests/unkernel-fixture.test.mjs
```
