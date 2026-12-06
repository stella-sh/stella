#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build
defaults=()
if [ -n "${STELLA_BACKEND_URL:-}" ]; then defaults+=("-DDEFAULT_BACKEND_URL=\"$STELLA_BACKEND_URL\""); fi
if [ -n "${STELLA_RELEASES_URL:-}" ]; then defaults+=("-DRELEASES_URL=\"${STELLA_RELEASES_URL%/}\""); fi
if [ -n "${STELLA_LINUX_UPDATE_PUBLIC_KEY:-}" ]; then
  if ! [[ "$STELLA_LINUX_UPDATE_PUBLIC_KEY" =~ ^[A-Za-z0-9+/]{43}=$ ]]; then
    echo "STELLA_LINUX_UPDATE_PUBLIC_KEY must be the base64 of a raw 32-byte Ed25519 key" >&2
    exit 1
  fi
  defaults+=("-DUPDATE_PUBLIC_KEY=\"$STELLA_LINUX_UPDATE_PUBLIC_KEY\"")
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
  defaults+=("-DRELEASE_PUBLIC_KEY=\"$STELLA_LAUNCHER_RELEASE_PUBLIC_KEY\"")
fi
if [ -n "${STELLA_APP_RELEASE_PUBLIC_KEY:-}" ]; then
  app_key_id="${STELLA_APP_RELEASE_PUBLIC_KEY%%:*}" app_key="${STELLA_APP_RELEASE_PUBLIC_KEY#*:}"
  if [ "$app_key_id" = "$STELLA_APP_RELEASE_PUBLIC_KEY" ] || [ "${#app_key_id}" -lt 1 ] || [ "${#app_key_id}" -gt 95 ] ||
    ! [[ "$app_key_id" =~ ^[A-Za-z0-9._-]+$ ]] || [ "${#app_key}" -ne 2648 ] || ! [[ "$app_key" =~ ^[A-Za-z0-9+/]+==$ ]]; then
    echo "STELLA_APP_RELEASE_PUBLIC_KEY must be <keyId>:<base64 of a 1984-byte ed25519+mldsa65 public key>" >&2
    exit 1
  fi
  defaults+=("-DAPP_RELEASE_PUBLIC_KEY=\"$STELLA_APP_RELEASE_PUBLIC_KEY\"")
fi
cc -O2 -g0 -Wall -Wextra -Wno-unused-parameter -Wno-deprecated-declarations \
  -DLAUNCHER_FONTS="\"$(cd ../common/fonts && pwd)\"" \
  -DLAUNCHER_VERSION="${STELLA_LAUNCHER_VERSION:-0}" \
  -DLAUNCHER_PUBLISHED="${STELLA_LAUNCHER_PUBLISHED:-0}" \
  ${defaults[@]+"${defaults[@]}"} \
  -o build/stella-launcher stella-launcher.c ../common/launcher_ui.c ../common/source_keeper.c \
  ../common/app_release.c ../common/pq/stella_pq.c ../common/pq/monocypher/monocypher.c ../common/pq/monocypher/monocypher-ed25519.c \
  $(pkg-config --cflags --libs gtk+-3.0 pangocairo pangoft2 fontconfig libcrypto) $(pkg-config --cflags libsecret-1) -ldl -lm -pthread
echo "Built $(pwd)/build/stella-launcher"
