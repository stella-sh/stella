# fflate 0.8.4 (vendored subset)

The streaming gzip reader (`Inflate`, `Gunzip`) and `strFromU8` from [fflate](https://github.com/101arrowz/fflate) 0.8.4, code copied unchanged from its `esm/browser.js` (npm tarball integrity sha512-31zLjOeUJqsPvFbeH42HtJbWsD1yuoqmx8qkBr34rC7FbWbN8R8wdFydoXLcT2zM+LjOdXZxUQ6e7lcub5vuoQ==, MIT, see LICENSE). `fflate.d.ts` carries the matching declarations from `esm/browser.d.ts`. Used by `src/game-pack.ts` to unpack gzip-packed Rune games.

Why vendored instead of a dependency: when an update adds an npm package, installed Windows apps with a personal draft check it with a fresh `bun install` inside a long scratch path, which fails with ENAMETOOLONG (260-character path limit), so the update never lands. Keeping this code in the repo means the release adds no package over them. Don't move it back to package.json while #109.2 installs are still updating.
