# psychoscript-web (vendored)

PsychoScript compiled to WebAssembly, the language Stella Views run in on the web (`../view-worker.ts`).

- Source: [1missthesun/psychoscript](https://github.com/1missthesun/psychoscript) branch `stella-views-perf`, commit
  `1c8ec30197ecfec2692b6fe253cb244b8eeea466` (the one the desktop engine pins, `psychoscript-mobile` in
  `engine/Cargo.toml`: anomalyco/psychoscript dev 24d94bc merged onto six perf commits from upstream's
  `opencode-carrier`), plus branch `web`'s `rust/crates/psychoscript-web` and `web/` at
  `e16ce7e65168f94e47efd092a61eb8b46e40e530`, with `psychoscript-web.patch` on top: the crate joins the workspace and
  drops `Runtime::typed_arrays(true)`, as typed arrays are always on at that commit. The language crate there already
  has the browser's clocks (`src/time.rs`) and yielding, so a view runs the same on both.
- `psychoscript_web_bg.wasm`: `web/scripts/build-wasm.sh` (release, thin LTO, wasm-bindgen 0.2.130, wasm-opt from
  binaryen version_133), sha256 `4a427a37f9512eb08feef55db17d5a0496fcd12410582264073a335f4a10db9e`.
- `psychoscript_web.js`: its wasm-bindgen 0.2.130 glue (`web/wasm/psychoscript_web.js`), unchanged but for the header.
- `psychoscript_web.d.ts`: types for the parts the worker uses.

To update: check out the new commit, add `rust/crates/psychoscript-web` and `web/` from branch `web`, apply
`psychoscript-web.patch` (or its equivalent), then run `web/scripts/build-wasm.sh` and copy `web/wasm/`'s
`psychoscript_web_bg.wasm` and `psychoscript_web.js`. Replace both together: the glue's imports are tied to the module.
