#!/usr/bin/env bash
# Re-makes engine/vendor/blitz-dom and engine/vendor/blitz-paint: Blitz exactly as published on crates.io at
# <version>, plus engine/vendor/blitz.patch (native HTML pages: inline elements' margin/border/padding take room
# in the line and paint their background, gradients and `background-clip: text`; text fields lay out number
# inputs, show placeholders and take values set from script; sliders draw and drag; `<select>` shows its option and opens a
# dropdown list; form controls take Chrome's default font size; the document lends its
# fonts to canvas text; `position: sticky` boxes hold against their scrollport, src/layout/sticky.rs; every load says what it is for in Sec-Fetch-Dest, so the page policy holds it to its origins). Run it when Blitz is bumped, then build: a patch that no longer applies fails here.
# Usage: scripts/vendor-blitz.sh <version>     e.g. scripts/vendor-blitz.sh 0.3.0-beta.6
set -euo pipefail
cd "$(dirname "$0")/../engine"
version="${1:?usage: scripts/vendor-blitz.sh <version>}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
for crate in blitz-dom blitz-paint; do
  curl -fsSL "https://static.crates.io/crates/$crate/$crate-$version.crate" -o "$tmp/$crate.tar.gz"
  tar -xzf "$tmp/$crate.tar.gz" -C "$tmp"
  rm -rf "vendor/$crate"
  mv "$tmp/$crate-$version" "vendor/$crate"
done
patch -p1 --quiet --no-backup-if-mismatch -d vendor < vendor/blitz.patch
echo "vendor/blitz-dom, vendor/blitz-paint: Blitz $version + vendor/blitz.patch"