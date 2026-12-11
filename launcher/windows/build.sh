#!/bin/bash
# Builds Stella.exe, the Windows launcher and supervisor: launcher/supervisor (Rust) for x86_64-pc-windows-gnu,
# with the shared C in launcher/common, the version resource, manifest, icon and fonts (stella-launcher.rc)
# linked in. Cross-builds from Linux with mingw-w64 (gcc-mingw-w64-x86-64, binutils-mingw-w64-x86-64) and the
# Rust x86_64-pc-windows-gnu target, or builds natively under MSYS2/MinGW.
set -euo pipefail
cd "$(dirname "$0")"
here="$(pwd)"
triple="${MINGW_TRIPLE:-x86_64-w64-mingw32}"
target="${STELLA_WINDOWS_RUST_TARGET:-x86_64-pc-windows-gnu}"
mkdir -p build

version="${STELLA_LAUNCHER_VERSION:-0}"
case "$version" in
  '' | *[!0-9]*) echo "STELLA_LAUNCHER_VERSION must be a whole number, not '$version'" >&2; exit 1 ;;
esac
version=$((10#$version))
published="${STELLA_LAUNCHER_PUBLISHED:-0}"
case "$published" in
  0 | 1) ;;
  *) echo "STELLA_LAUNCHER_PUBLISHED must be 0 or 1, not '$published'" >&2; exit 1 ;;
esac

if [ -n "${STELLA_LAUNCHER_RELEASE_PUBLIC_KEY:-}" ]; then
  if [ "${#STELLA_LAUNCHER_RELEASE_PUBLIC_KEY}" -ne 2648 ] || ! [[ "$STELLA_LAUNCHER_RELEASE_PUBLIC_KEY" =~ ^[A-Za-z0-9+/]+==$ ]]; then
    echo "STELLA_LAUNCHER_RELEASE_PUBLIC_KEY must be the base64 of a 1984-byte ed25519+mldsa65 public key" >&2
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

# launcher/supervisor/build.rs reads these (and STELLA_BACKEND_URL, STELLA_RELEASES_URL, STELLA_UPDATE_SIGNER,
# the two public keys) and bakes them in, as -D defines did for the C++ launcher.
export STELLA_LAUNCHER_VERSION="$version" STELLA_LAUNCHER_PUBLISHED="$published"
if [ -n "${STELLA_RELEASES_URL:-}" ]; then export STELLA_RELEASES_URL="${STELLA_RELEASES_URL%/}"; fi
export WINDRES="${WINDRES:-$triple-windres}"
cc_var="CC_${target//-/_}"
linker_var="CARGO_TARGET_$(echo "$target" | tr 'a-z-' 'A-Z_')_LINKER"
export "$cc_var"="${!cc_var:-${MINGW_CC:-$triple-gcc}}"
export "$linker_var"="${!linker_var:-${MINGW_CC:-$triple-gcc}}"
export "AR_${target//-/_}"="${MINGW_AR:-$triple-ar}"
# No libgcc / winpthread DLLs beside Stella.exe: everything links statically.
export RUSTFLAGS="${RUSTFLAGS:-} -C target-feature=+crt-static"

supervisor="$here/../supervisor"
if command -v rustup >/dev/null 2>&1 && ! rustup target list --installed | grep -qx "$target"; then
  rustup target add "$target"
fi
# The binary's path comes from cargo itself, wherever its target directory is (CARGO_TARGET_DIR, a shared cache).
exe="$(cargo build --release --locked --manifest-path "$supervisor/Cargo.toml" --target "$target" --message-format=json-render-diagnostics |
  python3 -I -c 'import json, sys
exe = ""
for line in sys.stdin:
    m = json.loads(line)
    if m.get("reason") == "compiler-artifact" and m.get("target", {}).get("name") == "stella-launcher" and m.get("executable"):
        exe = m["executable"]
print(exe)')"
[ -n "$exe" ] && [ -f "$exe" ] || { echo "cargo built no stella-launcher.exe" >&2; exit 1; }
cp -f "$exe" build/Stella.exe
if command -v "$triple-strip" >/dev/null 2>&1; then "$triple-strip" build/Stella.exe; fi
echo "Built $(pwd)/build/Stella.exe (version $version)"