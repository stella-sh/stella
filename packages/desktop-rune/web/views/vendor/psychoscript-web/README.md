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

Updates are automatic: Stella's PsychoScript is one line, 1missthesun/psychoscript `stella` (upstream dev + Stella's VM
changes), shared by Views (psychoscript-mobile) and the Rune sandbox (the fork's rune-psychoscript), and `stella-web` is
that line plus the web crate. The twice-daily Rune catch-up (`scripts/rune-catch-up.mjs`) merges upstream into both and,
when `stella-web`'s `rust/` tree differs from the one in `SOURCE`, takes this folder's `psychoscript_web_bg.wasm`,
`psychoscript_web.js` and `SOURCE` from CI's build of it (`.github/workflows/psychoscript-web.yml`, `ps_ref=<stella-web sha>`)
in the same pin commit that moves the engines. By hand: run that workflow and copy its artifact's three files here (the
glue keeps a two-line header naming its commit). Replace the module and glue together: the glue's imports are tied to it.
