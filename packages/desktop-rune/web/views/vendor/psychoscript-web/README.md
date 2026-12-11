# psychoscript-web (vendored)

PsychoScript compiled to WebAssembly, the language Stella Views run in on the web (`../view-worker.ts`).

- Source: [1missthesun/psychoscript](https://github.com/1missthesun/psychoscript) branch `stella-views-upstream-ec9ee59-web`,
  commit `78263158c5a83e6fab84109246611f72a4cea4eb`. That is `stella-views-upstream-ec9ee59`
  `4b7acbdb0a310c43a4131129926d6a3d367a9e8e` (anomalyco/psychoscript dev ec9ee59, v0.17.0, merged onto the fork, which keeps
  its GC fix and its program bytes: the commit the desktop engine pins), plus branch `web`'s `rust/crates/psychoscript-web`
  and `web/` at `e16ce7e65168f94e47efd092a61eb8b46e40e530` with `psychoscript-web.patch` on top (the crate joins the
  workspace and drops `Runtime::typed_arrays(true)`, as typed arrays are always on), plus `Program.withPrelude` over
  `Runtime::compile_after_prelude`: the Views runtime at a program's start doesn't count toward its size limit. The
  language crate already has the browser's clocks (`src/time.rs`) and yielding, so a view runs the same on both.
- `psychoscript_web_bg.wasm`: `web/scripts/build-wasm.sh` (release, thin LTO, wasm-bindgen 0.2.130, wasm-opt from
  binaryen version_133), sha256 `1d350970fefe4fa3a457c36f13afa7fac0126c3aa8806977c9ceb43536b49f37`.
- `psychoscript_web.js`: its wasm-bindgen 0.2.130 glue (`web/wasm/psychoscript_web.js`), unchanged but for the header.
- `psychoscript_web.d.ts`: types for the parts the worker uses.

To update: check out the new commit (or apply `psychoscript-web.patch` and the `withPrelude` commits to another base),
then run `web/scripts/build-wasm.sh` and copy `web/wasm/`'s `psychoscript_web_bg.wasm` and `psychoscript_web.js`.
Replace both together: the glue's imports are tied to the module.