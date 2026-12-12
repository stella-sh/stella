# psychoscript-web (vendored)

PsychoScript compiled to WebAssembly, the language Stella Views run in on the web (`../view-worker.ts`).

- Source: [1missthesun/psychoscript](https://github.com/1missthesun/psychoscript) branch `stella-views-upstream-bf593eb-web`,
  commit `191f24b8181c7b2118b04b42d962de7e8c5d2627`. That is `stella-views-upstream-bf593eb`
  `ea46fb4de15547aa51dcc94b71e054713c2e199f` (anomalyco/psychoscript dev bf593eb, Rust 0.8.1, merged onto the fork, which keeps
  its GC fix and its program bytes: the commit the desktop engine pins), plus branch `web`'s `rust/crates/psychoscript-web`
  and `web/` at `e16ce7e65168f94e47efd092a61eb8b46e40e530` with `psychoscript-web.patch` on top (the crate joins the
  workspace and drops `Runtime::typed_arrays(true)`, as typed arrays are always on), plus `Program.withPrelude` over
  `Runtime::compile_after_prelude`: the Views runtime at a program's start doesn't count toward its size limit. The
  language crate already has the browser's clocks (`src/time.rs`) and yielding, so a view runs the same on both.
- `psychoscript_web_bg.wasm`: `web/scripts/build-wasm.sh` (release, thin LTO, wasm-bindgen 0.2.130, wasm-opt from
  binaryen version_133), sha256 `784a9d844696b193346137b59181634d5940df19f0d567640f960e29324096df`.
- `psychoscript_web.js`: its wasm-bindgen 0.2.130 glue (`web/wasm/psychoscript_web.js`), unchanged but for the header.
- `psychoscript_web.d.ts`: types for the parts the worker uses.

To update: check out the new commit (or apply `psychoscript-web.patch` and the `withPrelude` commits to another base),
then run `web/scripts/build-wasm.sh` and copy `web/wasm/`'s `psychoscript_web_bg.wasm` and `psychoscript_web.js`.
Replace both together: the glue's imports are tied to the module.