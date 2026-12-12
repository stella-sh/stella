#!/usr/bin/env bash
# Re-makes engine/vendor/anyrender_vello_cpu: anyrender_vello_cpu exactly as published on crates.io at <version>, plus
# engine/vendor/anyrender_vello_cpu.patch (a target under 1 Mpx renders on its own thread instead of a pool of up to 8:
# every native HTML page has its own renderer, so a chat with 50 inline pages held 400 render threads; a large page
# gets at most 4). Run it when anyrender_vello_cpu is bumped, then build: a patch that no longer applies fails here. If
# upstream takes render settings, delete vendor/anyrender_vello_cpu and its patch entries.
# Usage: scripts/vendor-anyrender-vello-cpu.sh <version>     e.g. scripts/vendor-anyrender-vello-cpu.sh 0.19.0
set -euo pipefail
cd "$(dirname "$0")/../engine"
version="${1:?usage: scripts/vendor-anyrender-vello-cpu.sh <version>}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "https://static.crates.io/crates/anyrender_vello_cpu/anyrender_vello_cpu-$version.crate" -o "$tmp/crate.tar.gz"
tar -xzf "$tmp/crate.tar.gz" -C "$tmp"
rm -rf vendor/anyrender_vello_cpu
mv "$tmp/anyrender_vello_cpu-$version" vendor/anyrender_vello_cpu
patch -p1 --quiet --no-backup-if-mismatch -d vendor/anyrender_vello_cpu < vendor/anyrender_vello_cpu.patch
echo "vendor/anyrender_vello_cpu: anyrender_vello_cpu $version + vendor/anyrender_vello_cpu.patch"