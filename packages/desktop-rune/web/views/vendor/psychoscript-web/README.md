# psychoscript-web (vendored)

PsychoScript compiled to WebAssembly, the language Stella Views run in on the web (`../view-worker.ts`).

- Source: [1missthesun/psychoscript](https://github.com/1missthesun/psychoscript) branch `stella-views-upstream-003d174-web`,
  commit `564ef7b7ed65b0964068fe8b9ebccf542ec611a7`. That is `stella-views-upstream-003d174`
  `4005a43db5a2a88fafbdba07214e6bb3b4b55ff0` (anomalyco/psychoscript dev 003d174, Rust 0.9.0, merged onto the fork, which keeps
  its GC fix and its program bytes: the commit the desktop engine pins), plus branch `web`'s `rust/crates/psychoscript-web`
  and `web/` at `e16ce7e65168f94e47efd092a61eb8b46e40e530` with `psychoscript-web.patch` on top (the crate joins the
  workspace and drops `Runtime::typed_arrays(true)`, as typed arrays are always on), plus `Program.withPrelude` over
  `Runtime::compile_after_prelude`: the Views runtime at a program's start doesn't count toward its size limit. The
  language crate already has the browser's clocks (`src/time.rs`) and yielding, so a view runs the same on both.
- `psychoscript_web_bg.wasm`: `web/scripts/build-wasm.sh` (release, thin LTO, wasm-bindgen 0.2.130, wasm-opt from
  binaryen version_133), sha256 `2077fa78dcefe56b79b550aab98e8509d5fc614c566f2822ed0738b356908fb9`.
- `psychoscript_web.js`: its wasm-bindgen 0.2.130 glue (`web/wasm/psychoscript_web.js`), unchanged but for the header.
- `psychoscript_web.d.ts`: types for the parts the worker uses.

To update: check out the new commit (or apply `psychoscript-web.patch` and the `withPrelude` commits to another base),
then run `web/scripts/build-wasm.sh` and copy `web/wasm/`'s `psychoscript_web_bg.wasm` and `psychoscript_web.js`.
Replace both together: the glue's imports are tied to the module.