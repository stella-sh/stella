#!/bin/bash
# The published Linux launcher (launcher/supervisor, Rust) built inside Ubuntu 22.04, so it starts on 22.04, Debian 12
# and everything newer: the engine's compat image (packages/desktop-rune/engine/linux-build) with the engine's pinned
# Rust channel. Its own script, so nothing in the engine's source (its key, and so its pin) changes with the launcher.
#   launcher/linux/build-compat.sh   (STELLA_LAUNCHER_VERSION, STELLA_LAUNCHER_PUBLISHED and the key settings pass in)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
compat="$repo/packages/desktop-rune/engine/linux-build"
GLIBC_FLOOR="$(cat "$compat/glibc-floor")"

runtime="${CONTAINER_RUNTIME:-}"
if [ -z "$runtime" ]; then
  if command -v docker >/dev/null; then runtime=docker; elif command -v podman >/dev/null; then runtime=podman; else
    echo "build-compat needs docker or podman" >&2; exit 1
  fi
fi
case "$(uname -m)" in x86_64) arch=x64 ;; aarch64 | arm64) arch=arm64 ;; *) echo "unsupported machine: $(uname -m)" >&2; exit 1 ;; esac
platform=()
if [ -n "${LINUX_BUILD_ARCH:-}" ] && [ "$LINUX_BUILD_ARCH" != "$arch" ]; then
  case "$LINUX_BUILD_ARCH" in x64) platform=(--platform linux/amd64) ;; arm64) platform=(--platform linux/arm64) ;; *) echo "bad LINUX_BUILD_ARCH: '$LINUX_BUILD_ARCH' (x64 or arm64)" >&2; exit 64 ;; esac
  arch="$LINUX_BUILD_ARCH"
fi

image="stella-linux-compat:$(sha256sum "$compat/Dockerfile" | cut -c1-12)-$arch"
if ! "$runtime" image inspect "$image" >/dev/null 2>&1; then
  # Docker Hub sometimes refuses a pull (a login limit on a shared build machine): the same image, by the same digest,
  # comes from the first registry that hands it over. Chosen here, as the Dockerfile is part of the engine's key.
  pinned="$(sed -n 's/^FROM docker\.io\/library\/\([^ ]*@sha256:[0-9a-f]*\)$/\1/p' "$compat/Dockerfile")"
  [ -n "$pinned" ] || { echo "[build-compat] $compat/Dockerfile names no pinned docker.io/library image" >&2; exit 1; }
  base=""
  for registry in docker.io/library public.ecr.aws/docker/library mirror.gcr.io/library; do
    if "$runtime" pull ${platform[@]+"${platform[@]}"} "$registry/$pinned"; then base="$registry/$pinned"; break; fi
    echo "[build-compat] $registry did not hand over $pinned" >&2
  done
  [ -n "$base" ] || { echo "[build-compat] no registry handed over $pinned" >&2; exit 1; }
  echo "[build-compat] building $image (Ubuntu 22.04) from $base"
  compat_image() {
    { echo "FROM $base"; printf '%s\n' "$@"; sed '/^FROM /d' "$compat/Dockerfile"; } |
      "$runtime" build ${platform[@]+"${platform[@]}"} -t "$image" -f - "$compat"
  }
  # Ubuntu's servers disagree with each other while they sync, which fails apt for hours: once more from a mirror of
  # the same signed packages (x64 only; arm64's server has no such mirror and is just tried again).
  compat_image || {
    echo "[build-compat] the image did not build; once more from Azure's Ubuntu mirror" >&2
    compat_image "RUN sed -i -E 's#http://(archive|security)\.ubuntu\.com#http://azure.archive.ubuntu.com#' /etc/apt/sources.list"
  }
fi

# Runs as the caller, so everything written to the checkout and the cache stays theirs (podman: the caller's uid
# inside, and bind mounts relabelled for SELinux).
mount_opt=""
[ "$runtime" = podman ] && mount_opt=":z"
userns=()
[ "$runtime" = podman ] && userns=(--userns=keep-id)

# Its dependencies are all public crates, so the container fetches them itself into the cache, and the engine's
# pinned channel compiles against Ubuntu 22.04's glibc and GTK.
cache="${STELLA_COMPAT_CACHE:-$HOME/.cache/stella-linux-compat/$arch}"
mkdir -p "$cache/cargo" "$cache/rustup" "$cache/launcher-target"
channel="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$repo/packages/desktop-rune/engine/rust-toolchain.toml")"
envs=(-e CARGO_HOME="$cache/cargo" -e RUSTUP_HOME="$cache/rustup" -e CARGO_TARGET_DIR="$cache/launcher-target" -e RUSTUP_TOOLCHAIN="$channel")
for name in STELLA_BACKEND_URL STELLA_RELEASES_URL STELLA_LINUX_UPDATE_PUBLIC_KEY STELLA_LAUNCHER_RELEASE_PUBLIC_KEY STELLA_APP_RELEASE_PUBLIC_KEY STELLA_UPDATE_SIGNER STELLA_LAUNCHER_VERSION STELLA_LAUNCHER_PUBLISHED; do
  [ -n "${!name:-}" ] && envs+=(-e "$name")
done
"$runtime" run --rm --init ${platform[@]+"${platform[@]}"} ${userns[@]+"${userns[@]}"} --user "$(id -u):$(id -g)" \
  -e HOME=/tmp/home -v "$repo:$repo$mount_opt" -v "$cache:$cache$mount_opt" -w "$repo" "${envs[@]}" "$image" bash -euo pipefail -c '
    export PATH="$CARGO_HOME/bin:$PATH"
    if ! command -v rustup >/dev/null; then
      curl --proto "=https" --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none
    fi
    rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal
    rustc --version
    launcher/linux/build.sh
  '

binary="$repo/launcher/linux/build/stella-launcher"
newest="$(readelf -V -W "$binary" | python3 -I -c '
import re, sys
needs = [m.group(1) for m in re.finditer(r"Name: GLIBC_([0-9.]+)\s+Flags: (\S+)", sys.stdin.read()) if m.group(2) != "WEAK"]
print(max(needs, key=lambda v: tuple(int(p) for p in v.split(".")), default=""))')"
[ -n "$newest" ] || { echo "[build-compat] $binary names no glibc version" >&2; exit 1; }
if [ "$(printf '%s\n%s\n' "$newest" "$GLIBC_FLOOR" | sort -V | tail -1)" != "$GLIBC_FLOOR" ]; then
  echo "[build-compat] $binary needs glibc $newest, newer than the $GLIBC_FLOOR floor (Ubuntu 22.04)" >&2
  exit 1
fi
echo "[build-compat] $binary needs glibc $newest (floor $GLIBC_FLOOR)"
