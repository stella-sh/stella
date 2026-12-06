#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
triple="${MINGW_TRIPLE:-x86_64-w64-mingw32}"
cxx="${MINGW_CXX:-$triple-g++}"
# Debian's packaged compiler defaults to win32 threads; std::thread needs posix.
if command -v "$triple-g++-posix" >/dev/null 2>&1; then cxx="$triple-g++-posix"; fi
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

defaults=()
if [ -n "${STELLA_BACKEND_URL:-}" ]; then defaults+=("-DSTELLA_DEFAULT_BACKEND_URL=\"$STELLA_BACKEND_URL\""); fi
if [ -n "${STELLA_RELEASES_URL:-}" ]; then defaults+=("-DSTELLA_RELEASES_URL=\"${STELLA_RELEASES_URL%/}\""); fi
if [ -n "${STELLA_UPDATE_SIGNER:-}" ]; then defaults+=("-DSTELLA_UPDATE_SIGNER=\"$STELLA_UPDATE_SIGNER\""); fi
if [ -n "${STELLA_LAUNCHER_RELEASE_PUBLIC_KEY:-}" ]; then
  if [ "${#STELLA_LAUNCHER_RELEASE_PUBLIC_KEY}" -ne 2648 ] || ! [[ "$STELLA_LAUNCHER_RELEASE_PUBLIC_KEY" =~ ^[A-Za-z0-9+/]+==$ ]]; then
    echo "STELLA_LAUNCHER_RELEASE_PUBLIC_KEY must be the base64 of a 1984-byte ed25519+mldsa65 public key" >&2
    exit 1
  fi
  defaults+=("-DSTELLA_RELEASE_PUBLIC_KEY=\"$STELLA_LAUNCHER_RELEASE_PUBLIC_KEY\"")
fi
if [ -n "${STELLA_APP_RELEASE_PUBLIC_KEY:-}" ]; then
  app_key_id="${STELLA_APP_RELEASE_PUBLIC_KEY%%:*}" app_key="${STELLA_APP_RELEASE_PUBLIC_KEY#*:}"
  if [ "$app_key_id" = "$STELLA_APP_RELEASE_PUBLIC_KEY" ] || [ "${#app_key_id}" -lt 1 ] || [ "${#app_key_id}" -gt 95 ] ||
    ! [[ "$app_key_id" =~ ^[A-Za-z0-9._-]+$ ]] || [ "${#app_key}" -ne 2648 ] || ! [[ "$app_key" =~ ^[A-Za-z0-9+/]+==$ ]]; then
    echo "STELLA_APP_RELEASE_PUBLIC_KEY must be <keyId>:<base64 of a 1984-byte ed25519+mldsa65 public key>" >&2
    exit 1
  fi
  defaults+=("-DSTELLA_APP_RELEASE_PUBLIC_KEY=\"$STELLA_APP_RELEASE_PUBLIC_KEY\"")
fi

"$triple-windres" -DSTELLA_LAUNCHER_VERSION="$version" stella-launcher.rc -O coff -o build/stella-launcher.res.o
"${MINGW_CC:-$triple-gcc}" -std=c99 -O2 -Wall -Wextra -c ../common/launcher_ui.c -o build/launcher_ui.o
"${MINGW_CC:-$triple-gcc}" -std=c99 -O2 -Wall -Wextra -c ../common/source_keeper.c -o build/source_keeper.o
"${MINGW_CC:-$triple-gcc}" -std=c99 -O2 -Wall -Wextra -c ../common/app_release.c -o build/app_release.o
for pq in pq/stella_pq pq/monocypher/monocypher pq/monocypher/monocypher-ed25519; do
  "${MINGW_CC:-$triple-gcc}" -std=c99 -O2 -Wall -Wextra -c "../common/$pq.c" -o "build/$(basename "$pq").o"
done
"$cxx" -std=c++17 -O2 -Wall -Wextra -Wno-unused-parameter -Wno-cast-function-type \
  -municode -mwindows -static -static-libgcc -static-libstdc++ \
  -D_WIN32_WINNT=0x0A00 -DWINVER=0x0A00 -DSTELLA_LAUNCHER_VERSION="$version" -DSTELLA_LAUNCHER_PUBLISHED_BUILD="$published" \
  ${defaults[@]+"${defaults[@]}"} \
  -o build/Stella.exe stella-launcher.cpp build/launcher_ui.o build/source_keeper.o build/app_release.o \
  build/stella_pq.o build/monocypher.o build/monocypher-ed25519.o build/stella-launcher.res.o \
  -lwinhttp -lbcrypt -lcrypt32 -lcomctl32 -lole32 -loleaut32 -lshell32 -lshlwapi -luuid -ladvapi32 -lpropsys -ldwmapi \
  -lwintrust -ld2d1 -ldwrite -lwindowscodecs
"$triple-strip" build/Stella.exe
echo "Built $(pwd)/build/Stella.exe (version $version)"
