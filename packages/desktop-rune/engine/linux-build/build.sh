#!/bin/bash
set -euo pipefail

what="${1:-}"
profile="${2:-dist}"
triple="${3:-}"
case "$what" in launcher | engine) ;; *) echo "usage: [ENGINE_FEATURES=hermes] $0 engine [dist|release] [<target triple>] | launcher" >&2; exit 64 ;; esac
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
platform=()
if [ -n "${LINUX_BUILD_ARCH:-}" ] && [ "$LINUX_BUILD_ARCH" != "$arch" ]; then
  case "$LINUX_BUILD_ARCH" in x64) platform=(--platform linux/amd64) ;; arm64) platform=(--platform linux/arm64) ;; *) echo "bad LINUX_BUILD_ARCH: '$LINUX_BUILD_ARCH' (x64 or arm64)" >&2; exit 64 ;; esac
  arch="$LINUX_BUILD_ARCH"
fi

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
  # launcher/supervisor (Rust): its dependencies are all public crates, so the container fetches them itself into
  # the cache, and its own toolchain (the engine's pinned channel) compiles against Ubuntu 22.04's glibc and GTK.
  cache="${STELLA_COMPAT_CACHE:-$HOME/.cache/stella-linux-compat/$arch}"
  mkdir -p "$cache/cargo" "$cache/rustup" "$cache/launcher-target"
  channel="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$repo/packages/desktop-rune/engine/rust-toolchain.toml")"
  envs=(-e CARGO_HOME="$cache/cargo" -e RUSTUP_HOME="$cache/rustup" -e CARGO_TARGET_DIR="$cache/launcher-target"
    -e RUSTUP_TOOLCHAIN="$channel")
  for name in STELLA_BACKEND_URL STELLA_RELEASES_URL STELLA_LINUX_UPDATE_PUBLIC_KEY STELLA_LAUNCHER_RELEASE_PUBLIC_KEY STELLA_APP_RELEASE_PUBLIC_KEY STELLA_UPDATE_SIGNER STELLA_LAUNCHER_VERSION STELLA_LAUNCHER_PUBLISHED; do
    [ -n "${!name:-}" ] && envs+=(-e "$name")
  done
  run "${envs[@]}" -v "$cache:$cache$mount_opt" "$image" bash -euo pipefail -c '
    export PATH="$CARGO_HOME/bin:$PATH"
    if ! command -v rustup >/dev/null; then
      curl --proto "=https" --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none
    fi
    rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal
    rustc --version
    launcher/linux/build.sh
  '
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

# ENGINE_FEATURES=hermes (comma-separated cargo features): the engine links the Hermes VM. Its pinned source (a private
# fork) and mimalloc are fetched here with the host's credentials; the container compiles them with its clang
# (jsvm/hermes/build-hermes.ts, run by the host's bun) into the cache build.rs reads.
features="${ENGINE_FEATURES:-}"
hermes=""
case ",$features," in *,hermes,*) hermes=1 ;; esac
bun_mount=()
if [ -n "$hermes" ]; then
  host_bun="$(command -v "${HOST_BUN:-bun}")" || { echo "[linux-build] ENGINE_FEATURES=hermes needs bun on the host (HOST_BUN)" >&2; exit 1; }
  host_bun="$(readlink -f "$host_bun")"
  mkdir -p "$cache/hermes"
  "$host_bun" "$engine/jsvm/hermes/build-hermes.ts" ${triple:+--target "$triple"} --cache "$cache/hermes" --fetch-only
  bun_mount=(-v "$host_bun:/usr/local/bin/bun:ro")
fi

container_env=(-e CARGO_HOME="$cache/cargo" -e RUSTUP_HOME="$cache/rustup" -e CARGO_TARGET_DIR="$target"
  -e CARGO_NET_OFFLINE=true -e CARGO_TERM_COLOR="${CARGO_TERM_COLOR:-auto}" -e STELLA_HERMES_CACHE="$cache/hermes")
[ -n "${CARGO_BUILD_JOBS:-}" ] && container_env+=(-e CARGO_BUILD_JOBS)
mounts=(-v "$cache:$cache$mount_opt" -v "$target:$target$mount_opt" ${bun_mount[@]+"${bun_mount[@]}"})

# LINUX_BUILD_MBX=<a static (musl) mbx binary>: cargo runs through mbx in the container, so every compiled crate is
# kept in mbx's content-addressed store (MBX_CACHE_DIR, mounted at the same path) and a later build, on this machine
# or another one given that store, compiles only the crates whose inputs changed. CI restores and saves the store
# (.github/actions/engine-caches); MBX_CACHE_EXPORT_GROUP names this job's builds for that save.
cargo_cmd=cargo
if [ -n "${LINUX_BUILD_MBX:-}" ]; then
  [ -x "$LINUX_BUILD_MBX" ] || { echo "[linux-build] LINUX_BUILD_MBX=$LINUX_BUILD_MBX is not an executable" >&2; exit 1; }
  [ -n "${MBX_CACHE_DIR:-}" ] || { echo "[linux-build] LINUX_BUILD_MBX needs MBX_CACHE_DIR (the store to build into)" >&2; exit 1; }
  mkdir -p "$MBX_CACHE_DIR"
  MBX_CACHE_DIR="$(cd "$MBX_CACHE_DIR" && pwd)"
  mounts+=(-v "$(readlink -f "$LINUX_BUILD_MBX"):/usr/local/bin/mbx:ro" -v "$MBX_CACHE_DIR:$MBX_CACHE_DIR$mount_opt")
  container_env+=(-e MBX_CACHE_DIR="$MBX_CACHE_DIR")
  for name in $(compgen -e | grep -E '^MBX_' | grep -v '^MBX_CACHE_DIR$'); do container_env+=(-e "$name"); done
  cargo_cmd=mbx
fi
run "${container_env[@]}" "${mounts[@]}" -w "$engine" "$image" bash -euo pipefail -c '
  export PATH="$CARGO_HOME/bin:$PATH"
  if ! command -v rustup >/dev/null; then
    curl --proto "=https" --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none
  fi
  rustup toolchain install --profile minimal
  rustc --version
  if [ -n "$3" ]; then
    case ",$3," in *,hermes,*) bun jsvm/hermes/build-hermes.ts ${2:+--target "$2"} --cache "$STELLA_HERMES_CACHE" --jobs "$(nproc)" ;; esac
    "$4" build --locked --offline --profile "$1" ${2:+--target "$2"} --features "$3"
  else
    "$4" build --locked --offline --profile "$1" ${2:+--target "$2"}
  fi
' compat-build "$profile" "$triple" "$features" "$cargo_cmd"
binary="$target/${triple:+$triple/}$profile/stella-engine"
check_floor "$binary"
echo "[linux-build] built $binary"
