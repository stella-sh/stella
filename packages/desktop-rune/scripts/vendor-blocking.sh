#!/usr/bin/env bash
# Re-makes engine/vendor/blocking: blocking exactly as published on crates.io at <version>, plus
# engine/vendor/blocking.patch (a pool thread within the pool's limit never stops, and upstream still
# wakes it every 500 ms to check whether it should: zbus's and async-process's idle thread kept an
# idle engine waking twice a second). Run it when blocking is bumped, then build: a patch that no
# longer applies fails here. If upstream blocking takes the change, delete vendor/blocking and its patch entry.
# Usage: scripts/vendor-blocking.sh <version>     e.g. scripts/vendor-blocking.sh 1.7.0
set -euo pipefail
cd "$(dirname "$0")/../engine"
version="${1:?usage: scripts/vendor-blocking.sh <version>}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "https://static.crates.io/crates/blocking/blocking-$version.crate" -o "$tmp/crate.tar.gz"
tar -xzf "$tmp/crate.tar.gz" -C "$tmp"
rm -rf vendor/blocking
mv "$tmp/blocking-$version" vendor/blocking
patch -p1 --quiet --no-backup-if-mismatch -d vendor/blocking < vendor/blocking.patch
echo "vendor/blocking: blocking $version + vendor/blocking.patch"
