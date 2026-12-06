# @noble/post-quantum 0.7.1 (vendored)

The built ES modules this repo uses from [@noble/post-quantum](https://github.com/paulmillr/noble-post-quantum) 0.7.1, unchanged (npm tarball integrity sha512-+P9981IiAnVh+rmcubozzVwrEy3XsN/tMhTnvsjV9VDaYpOnNCqWqKo2FLWxbu92YHfjGIlE5X…, MIT, see LICENSE). They import `@noble/curves` and `@noble/hashes` 2.4.0, which `packages/contracts` already depends on.

Why vendored instead of a dependency: Stella #86 to #87.1 check an update that needs a restart by building it against the packages they already have installed. A version that adds an npm package can't build there, so those installs refused every release from #89 on (when this package arrived) and stayed behind. Keeping this code in the repo means a release adds no package over them, so they can update. Don't move it back to package.json while installs older than #90.2 are still updating.
