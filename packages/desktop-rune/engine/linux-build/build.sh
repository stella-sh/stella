#!/bin/bash
# Builds Stella's Linux engine or launcher inside Ubuntu 22.04 (the Dockerfile beside this), so
# they link Ubuntu 22.04's glibc (2.35) and libraries and start on 22.04, Debian 12 (most
# Chromebooks' Linux) and every newer distro. A binary built on the host links the host's glibc
# instead: built on Ubuntu 24.04 the launcher needed glibc 2.38, so neither Debian 12 nor Ubuntu
# 22.04 could install or start Stella.
#
#   packages/desktop-rune/engine/linux-build/build.sh engine [dist|release] [<target triple>]
#       -> $ENGINE_TARGET_DIR[/<target triple>]/<profile>/stella-engine
#   packages/desktop-rune/engine/linux-build/build.sh launcher
#       -> launcher/linux/build/stella-launcher (reads launcher/linux/build.sh's STELLA_* variables)
#
# It lives in the engine folder so the build environment is part of the engine key
# (scripts/engine-version.mjs): an engine built on another base is a new engine version.
# Builds for the machine's own architecture (x64 or arm64) with Docker or Podman. Cargo's
# registry and git checkouts, the toolchain (rustup) and, unless ENGINE_TARGET_DIR says otherwise,
# the target dir live under STELLA_COMPAT_CACHE (default ~/.cache/stella-linux-compat/<arch>), never
# a target the host also builds into: build scripts compiled against a newer glibc can't run in the
# container. Dependencies are fetched on the host first (HOST_CARGO, default cargo; that's where
# the private Rune repo's credentials are), then the container builds offline.
# Afterwards it checks the binary needs no glibc newer than ./glibc-floor.
set -euo pipefail

what="${1:-}"
profile="${2:-dist}"
triple="${3:-}"
case "$what" in launcher | engine) ;; *) echo "usage: $0 engine [dist|release] [<target triple>] | launcher" >&2; exit 64 ;; esac
case "$profile" in dist | release) ;; *) echo "bad profile: '$profile' (dist or release)" >&2; exit 64 ;; esac

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
GLIBC_FLOOR="$(cat "$here/glibc-floor")"

runtime="${CONTAINER_RUNTIME:-}"
if [ -z "$runtime" ]; then
  if command -v docker >/dev/null; then runtime=docker; elif command -v podman >/dev/null; then runtime=podman; else
    echo "linux-build needs docker or podman" >&2; exit 1
  fi
fi
case "$(uname -m)" in x86_64) arch=x64 ;; aarch64 | arm64) arch=arm64 ;; *) echo "unsupported machine: $(uname -m)" >&2; exit 1 ;; esac
# LINUX_BUILD_ARCH=arm64 on an x64 machine (or x64 on arm64) builds in an emulated container
# (binfmt/QEMU): far slower, the same result as a native build.
platform=()
if [ -n "${LINUX_BUILD_ARCH:-}" ] && [ "$LINUX_BUILD_ARCH" != "$arch" ]; then
  case "$LINUX_BUILD_ARCH" in x64) platform=(--platform linux/amd64) ;; arm64) platform=(--platform linux/arm64) ;; *) echo "bad LINUX_BUILD_ARCH: '$LINUX_BUILD_ARCH' (x64 or arm64)" >&2; exit 64 ;; esac
  arch="$LINUX_BUILD_ARCH"
fi

# The image is named after its Dockerfile, so a changed Dockerfile builds a new one and an
# unchanged one is reused.
image="stella-linux-compat:$(sha256sum "$here/Dockerfile" | cut -c1-12)-$arch"
if ! "$runtime" image inspect "$image" >/dev/null 2>&1; then
  echo "[linux-build] building $image (Ubuntu 22.04)"
  "$runtime" build ${platform[@]+"${platform[@]}"} -t "$image" -f "$here/Dockerfile" "$here"
fi

# Runs as the caller, so everything written to the checkout and the cache stays theirs.
# Podman: the caller's own uid inside, and bind mounts relabelled (:z) so SELinux (Fedora) lets the
# container use them.
mount_opt=""
[ "$runtime" = podman ] && mount_opt=":z"
run() {
  local userns=()
  [ "$runtime" = podman ] && userns=(--userns=keep-id)
  "$runtime" run --rm --init ${platform[@]+"${platform[@]}"} ${userns[@]+"${userns[@]}"} --user "$(id -u):$(id -g)" \
    -e HOME=/tmp/home -v "$repo:$repo$mount_opt" -w "$repo" "$@"
}

# The highest GLIBC_x.y a binary requires, weak references (optional symbols) left out.
newest_glibc() {
  python3 -I - "$1" <<'PY'
import re, subprocess, sys
out = subprocess.run(["readelf", "-V", "-W", sys.argv[1]], capture_output=True, text=True, check=True).stdout
needs = [m.group(1) for m in re.finditer(r"Name: GLIBC_([0-9.]+)\s+Flags: (\S+)", out) if m.group(2) != "WEAK"]
print(max(needs, key=lambda v: tuple(int(p) for p in v.split(".")), default=""))
PY
}

check_floor() {
  local binary="$1" newest
  newest="$(newest_glibc "$binary")"
  [ -n "$newest" ] || { echo "[linux-build] $binary names no glibc version" >&2; exit 1; }
  if [ "$(printf '%s\n%s\n' "$newest" "$GLIBC_FLOOR" | sort -V | tail -1)" != "$GLIBC_FLOOR" ]; then
    echo "[linux-build] $binary needs glibc $newest, newer than the $GLIBC_FLOOR floor (Ubuntu 22.04)" >&2
    exit 1
  fi
  echo "[linux-build] $binary needs glibc $newest (floor $GLIBC_FLOOR)"
}

if [ "$what" = launcher ]; then
  envs=()
  for name in STELLA_BACKEND_URL STELLA_RELEASES_URL STELLA_LINUX_UPDATE_PUBLIC_KEY STELLA_LAUNCHER_VERSION STELLA_LAUNCHER_PUBLISHED; do
    [ -n "${!name:-}" ] && envs+=(-e "$name")
  done
  run ${envs[@]+"${envs[@]}"} "$image" launcher/linux/build.sh
  check_floor "$repo/launcher/linux/build/stella-launcher"
  exit 0
fi

cache="${STELLA_COMPAT_CACHE:-$HOME/.cache/stella-linux-compat/$arch}"
engine="$repo/packages/desktop-rune/engine"
target="${ENGINE_TARGET_DIR:-$cache/target}"
mkdir -p "$cache/cargo" "$cache/rustup" "$target"
target="$(cd "$target" && pwd)"

# The Rune and PsychoScript git dependencies are private: fetch with the host's git and credentials.
# Any cargo reads the lockfile the same way; the container's own toolchain compiles.
host_cargo="${HOST_CARGO:-cargo}"
CARGO_HOME="$cache/cargo" CARGO_NET_GIT_FETCH_WITH_CLI=true "$host_cargo" fetch --locked --manifest-path "$engine/Cargo.toml"

container_env=(-e CARGO_HOME="$cache/cargo" -e RUSTUP_HOME="$cache/rustup" -e CARGO_TARGET_DIR="$target"
  -e CARGO_NET_OFFLINE=true -e CARGO_TERM_COLOR="${CARGO_TERM_COLOR:-auto}")
[ -n "${CARGO_BUILD_JOBS:-}" ] && container_env+=(-e CARGO_BUILD_JOBS)
mounts=(-v "$cache:$cache$mount_opt" -v "$target:$target$mount_opt")
run "${container_env[@]}" "${mounts[@]}" -w "$engine" "$image" bash -euo pipefail -c '
  export PATH="$CARGO_HOME/bin:$PATH"
  if ! command -v rustup >/dev/null; then
    curl --proto "=https" --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none
  fi
  rustup toolchain install --profile minimal
  rustc --version
  cargo build --locked --offline --profile "$1" ${2:+--target "$2"}
' compat-build "$profile" "$triple"
binary="$target/${triple:+$triple/}$profile/stella-engine"
check_floor "$binary"
echo "[linux-build] built $binary"
