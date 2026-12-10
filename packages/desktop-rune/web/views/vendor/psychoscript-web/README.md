# psychoscript-web (vendored)

PsychoScript compiled to WebAssembly, the language Stella Views run in on the web (`../view-worker.ts`).

- Source: [1missthesun/psychoscript](https://github.com/1missthesun/psychoscript) branch `stella-views-upstream-7005898-web`,
  commit `4fef48e45d89f91ba656e9e223f9641a5074141f`. That is `stella-views-upstream-7005898`
  `df9cc18d1488346e934f823c7c27aa56e2396852` (anomalyco/psychoscript dev 7005898 merged onto the fork, which keeps its GC
  fix: the commit the desktop engine pins), plus branch `web`'s `rust/crates/psychoscript-web` and `web/` at
  `e16ce7e65168f94e47efd092a61eb8b46e40e530` with `psychoscript-web.patch` on top (the crate joins the workspace and
  drops `Runtime::typed_arrays(true)`, as typed arrays are always on), plus `Program.withPrelude` over
  `Runtime::compile_after_prelude`: the Views runtime at a program's start doesn't count toward its size limit. The
  language crate already has the browser's clocks (`src/time.rs`) and yielding, so a view runs the same on both.
- `psychoscript_web_bg.wasm`: `web/scripts/build-wasm.sh` (release, thin LTO, wasm-bindgen 0.2.130, wasm-opt from
  binaryen version_133), sha256 `4a53b87711039b6f6578afefc6d0520624a342cbf246eee48025ed47f8a6d529`.
- `psychoscript_web.js`: its wasm-bindgen 0.2.130 glue (`web/wasm/psychoscript_web.js`), unchanged but for the header.
- `psychoscript_web.d.ts`: types for the parts the worker uses.

To update: check out the new commit (or apply `psychoscript-web.patch` and the `withPrelude` commits to another base),
then run `web/scripts/build-wasm.sh` and copy `web/wasm/`'s `psychoscript_web_bg.wasm` and `psychoscript_web.js`.
Replace both together: the glue's imports are tied to the module.