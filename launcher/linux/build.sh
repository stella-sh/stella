#!/bin/bash
# Builds the Linux launcher (launcher/supervisor, the one Rust supervisor all three OSes share) into
# build/stella-launcher. Release builds run it inside packages/desktop-rune/engine/linux-build (Ubuntu 22.04,
# the glibc floor); a host build works the same way for local checks.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build
if [ -n "${STELLA_LINUX_UPDATE_PUBLIC_KEY:-}" ] && ! [[ "$STELLA_LINUX_UPDATE_PUBLIC_KEY" =~ ^[A-Za-z0-9+/]{43}=$ ]]; then
  echo "STELLA_LINUX_UPDATE_PUBLIC_KEY must be the base64 of a raw 32-byte Ed25519 key" >&2
  exit 1
fi
if [ -n "${STELLA_LAUNCHER_RELEASE_PUBLIC_KEY:-}" ]; then
  if [ "${#STELLA_LAUNCHER_RELEASE_PUBLIC_KEY}" -ne 2648 ] || ! [[ "$STELLA_LAUNCHER_RELEASE_PUBLIC_KEY" =~ ^[A-Za-z0-9+/]+==$ ]]; then
    echo "STELLA_LAUNCHER_RELEASE_PUBLIC_KEY must be the base64 of a 1984-byte ed25519+mldsa65 public key" >&2
    exit 1
  fi
  if [ -n "${STELLA_LINUX_UPDATE_PUBLIC_KEY:-}" ] &&
    [ "$(printf '%s' "$STELLA_LAUNCHER_RELEASE_PUBLIC_KEY" | base64 -d | head -c 32 | base64 -w0)" != "$STELLA_LINUX_UPDATE_PUBLIC_KEY" ]; then
    echo "STELLA_LAUNCHER_RELEASE_PUBLIC_KEY's Ed25519 half must be STELLA_LINUX_UPDATE_PUBLIC_KEY" >&2
    exit 1
  fi
fi
if [ -n "${STELLA_APP_RELEASE_PUBLIC_KEY:-}" ]; then
  app_key_id="${STELLA_APP_RELEASE_PUBLIC_KEY%%:*}" app_key="${STELLA_APP_RELEASE_PUBLIC_KEY#*:}"
  if [ "$app_key_id" = "$STELLA_APP_RELEASE_PUBLIC_KEY" ] || [ "${#app_key_id}" -lt 1 ] || [ "${#app_key_id}" -gt 95 ] ||
    ! [[ "$app_key_id" =~ ^[A-Za-z0-9._-]+$ ]] || [ "${#app_key}" -ne 2648 ] || ! [[ "$app_key" =~ ^[A-Za-z0-9+/]+==$ ]]; then
    echo "STELLA_APP_RELEASE_PUBLIC_KEY must be <keyId>:<base64 of a 1984-byte ed25519+mldsa65 public key>" >&2
    exit 1
  fi
fi
# build.rs bakes STELLA_LAUNCHER_VERSION, STELLA_LAUNCHER_PUBLISHED, STELLA_BACKEND_URL, STELLA_RELEASES_URL and the
# keys above in. The binary's path comes from cargo itself, wherever its target directory is.
exe="$(cargo build --release --locked --manifest-path ../supervisor/Cargo.toml --message-format=json-render-diagnostics |
  python3 -I -c 'import json, sys
exe = ""
for line in sys.stdin:
    m = json.loads(line)
    if m.get("reason") == "compiler-artifact" and m.get("target", {}).get("name") == "stella-launcher" and m.get("executable"):
        exe = m["executable"]
print(exe)')"
[ -n "$exe" ] && [ -x "$exe" ] || { echo "cargo built no stella-launcher" >&2; exit 1; }
cp -f "$exe" build/stella-launcher.tmp
mv -f build/stella-launcher.tmp build/stella-launcher
echo "Built $(pwd)/build/stella-launcher"