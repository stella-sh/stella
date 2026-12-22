#!/usr/bin/env bash
# Re-makes engine/vendor/hayro-font: Darkline's copy of the crate at <rev>, plus
# engine/vendor/hayro-font.patch (text under 9 px is drawn unhinted: hinting closed the gaps in small
# 6s and 8s, so a phone number read wrong). Run it when Darkline is bumped, then build: a patch that no
# longer applies fails here. If Darkline takes the change, delete vendor/hayro-font and point its patch
# entry at Darkline like the others.
# Usage: scripts/vendor-hayro-font.sh <Darkline commit>
set -euo pipefail
cd "$(dirname "$0")/../engine"
rev="${1:?usage: scripts/vendor-hayro-font.sh <Darkline commit>}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "https://codeload.github.com/anomalyco/darkline/tar.gz/$rev" -o "$tmp/darkline.tar.gz"
tar -xzf "$tmp/darkline.tar.gz" -C "$tmp" "darkline-$rev/vendor/hayro-font"
rm -rf vendor/hayro-font
mv "$tmp/darkline-$rev/vendor/hayro-font" vendor/hayro-font
patch -p1 --quiet --no-backup-if-mismatch -d vendor/hayro-font < vendor/hayro-font.patch
echo "vendor/hayro-font: Darkline $rev + vendor/hayro-font.patch"