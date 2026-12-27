#!/bin/bash
# Builds the desktop engine (stella-engine) for Linux and Windows, x64 and arm64, on one x64 Linux machine, from a
# commit, as .github/workflows/build-rune-engine.yml does on GitHub's machines: same Rust, same profile, same features,
# same Ubuntu 22.04 libraries, same clang for Hermes. linux-x64 builds in engine/linux-build's own container; the other
# three cross-compile in the container of the Dockerfile beside this.
#
#   packages/desktop-rune/scripts/local-build/build-engines.sh [--commit <commit>] [--out <dir>] [<platform>...]
#
# Platforms: linux-x64 linux-arm64 win-x64 win-arm64 (default: all four, together). For each: <out>/stella-engine-
# <platform>[.exe], its .sha256 and its .json. Needs docker with arm64 emulation (binfmt, only to install packages once),
# bun, node, git with access to the private Rune and Hermes repositories, cargo, xwin (first run) and python3.
#
#   --commit <commit>  what to build (default HEAD of this checkout)
#   --src <dir>        build a checkout as it is instead, uncommitted changes included (measuring; the .json says so)
#   --out <dir>        default <cache>/out/<engine version>
#   --fresh <dir>      Hermes, compiled crates and targets in <dir> instead of the kept caches (a build from nothing)
#   --cargo-args <s>   more arguments for cargo build
#
# Kept between runs in STELLA_LOCAL_ENGINE_CACHE (default ~/.cache/stella-local-engine): sources, cargo, rustup, Hermes,
# ANGLE, the Windows SDK, mbx's store of compiled crates and one target directory per platform.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
cache="${STELLA_LOCAL_ENGINE_CACHE:-$HOME/.cache/stella-local-engine}"
profile="${PROFILE:-dist}"
features="${ENGINE_FEATURES:-hermes}"
jobs="${JOBS:-$(nproc)}"
commit=HEAD src="" out="" fresh="" cargo_args="" platforms=()
usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//' >&2; exit 64; }
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) commit="$2"; shift 2 ;;
    --src) src="$(cd "$2" && pwd)"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --fresh) mkdir -p "$2"; fresh="$(cd "$2" && pwd)"; shift 2 ;;
    --cargo-args) cargo_args="$2"; shift 2 ;;
    linux-x64 | linux-arm64 | win-x64 | win-arm64) platforms+=("$1"); shift ;;
    *) usage ;;
  esac
done
[ ${#platforms[@]} -gt 0 ] || platforms=(linux-x64 linux-arm64 win-x64 win-arm64)

# The machine's shared lane for heavy builds, where there is one (omarchy): the whole run is one lease.
lane="$HOME/.stella/shell-shims/heavy/stella-heavy"
if [ -z "${STELLA_HEAVY_LEASE_HELD:-}" ] && [ -f "$lane" ]; then
  args=(--commit "$commit" --cargo-args "$cargo_args")
  [ -n "$src" ] && args+=(--src "$src")
  [ -n "$out" ] && args+=(--out "$out")
  [ -n "$fresh" ] && args+=(--fresh "$fresh")
  exec perl "$lane" run --name "engine builds (${platforms[*]})" -- "$0" "${args[@]}" "${platforms[@]}"
fi

mkdir -p "$cache"
exec 9>"$cache/lock"
flock -n 9 || { echo "[engines] waiting for another engine build here"; flock 9; }

say() { echo "[engines $(date +%H:%M:%S)] $*"; }
now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$(now)" 'BEGIN { printf "%.1f", b - a }'; }
load() { cut -d' ' -f1 /proc/loadavg; }
has() { local p; for p in "${platforms[@]}"; do [ "$p" = "$1" ] && return 0; done; return 1; }
triple_of() { case "$1" in linux-x64) echo x86_64-unknown-linux-gnu ;; linux-arm64) echo aarch64-unknown-linux-gnu ;; win-x64) echo x86_64-pc-windows-msvc ;; win-arm64) echo aarch64-pc-windows-msvc ;; esac; }
exe_of() { case "$1" in win-*) echo .exe ;; esac; }

# --- the source -------------------------------------------------------------
if [ -n "$src" ]; then
  sha="$(git -C "$src" rev-parse HEAD)"
  [ -z "$(git -C "$src" status --porcelain -- packages/desktop-rune)" ] && dirty=false || dirty=true
else
  sha="$(git -C "$repo" rev-parse --verify "$commit^{commit}")"
  dirty=false
  src="$cache/src"
  [ -d "$src/.git" ] || git init -q "$src"
  # Only files that differ are rewritten, so cargo's own record of what is unchanged stays good.
  git -C "$src" fetch -q --depth 1 "file://$(cd "$repo" && realpath "$(git rev-parse --git-common-dir)")" "$sha"
  git -C "$src" checkout -q -f --detach FETCH_HEAD
  git -C "$src" clean -fdq -- packages/desktop-rune
fi
version="$(node "$repo/scripts/engine-version.mjs" "$sha")"
out="${out:-$cache/out/$version}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
engine="$src/packages/desktop-rune/engine"
mkdir -p "$engine/target"
say "engine $version from ${sha:0:12}$([ "$dirty" = true ] && echo " with uncommitted changes"): ${platforms[*]}, load $(load)"

# --- what is fetched or made once -------------------------------------------
work="${fresh:-$cache}"
mkdir -p "$cache"/{cargo,rustup,angle,bin} "$work"/{hermes/x64,hermes/arm64,mbx,target,logs}

hash="$(sha256sum "$engine/linux-build/Dockerfile" | cut -c1-12)"
base="stella-engine-base:$hash-x64" base_arm64="stella-engine-base:$hash-arm64"
image_for() { # <docker platform> <tag>
  docker image inspect "$2" >/dev/null 2>&1 || docker build --pull --no-cache --platform "$1" -t "$2" -f "$engine/linux-build/Dockerfile" "$engine/linux-build"
}
image_for linux/amd64 "$base"
cross=""
if has linux-arm64 || has win-x64 || has win-arm64; then
  image_for linux/arm64 "$base_arm64"
  cross="stella-engine-cross:$hash-$(cd "$here" && find Dockerfile cross -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-12)"
  docker image inspect "$cross" >/dev/null 2>&1 ||
    docker build --build-arg "BASE=$base" --build-arg "SYSROOT=$base_arm64" -t "$cross" -f "$here/Dockerfile" "$here"
fi

# Microsoft's C runtime and SDK, the versions on GitHub's Windows runners (Visual Studio 18, toolset 14.52).
msvc=14.52 sdk=10.0.26100
xwin="$cache/xwin-$msvc-$sdk"
if { has win-x64 || has win-arm64; } && [ ! -f "$xwin/.done" ]; then
  xwin --accept-license --manifest-version 18 --cache-dir "$cache/xwin-download" --arch x86_64,aarch64 --crt-version "$msvc" --sdk-version "$sdk" splat --output "$xwin"
  touch "$xwin/.done"
  rm -rf "$cache/xwin-download"
fi

# The same mbx as CI's (.github/actions/engine-caches), as a static binary for the containers.
mbx="$cache/bin/mbx-2.0.1"
if [ ! -x "$mbx" ]; then
  tmp="$(mktemp -d "$cache/bin/.mbx.XXXXXX")"
  curl -fsSL -o "$tmp/mbx.tar.gz" https://github.com/jdx/mr-boxington/releases/download/v2.0.1/mbx-x86_64-unknown-linux-musl.tar.gz
  echo "e05794a84b9c8d7a246733ff3af49e51217a6b2f7ef50eb5685620d416e65047  $tmp/mbx.tar.gz" | sha256sum -c - >/dev/null
  tar -xzf "$tmp/mbx.tar.gz" -C "$tmp"
  mv "$tmp/mbx" "$mbx"
  rm -rf "$tmp"
fi
bun="$(readlink -f "$(bun -e 'console.log(process.execPath)')")" # the program itself, also where `bun` is a wrapper

# Private sources are fetched here, with this user's git access; the containers have none and compile offline.
CARGO_HOME="$cache/cargo" CARGO_NET_GIT_FETCH_WITH_CLI=true STELLA_HEAVY_LEASE=0 cargo fetch --locked --manifest-path "$engine/Cargo.toml" >"$work/logs/fetch.log" 2>&1 || { tail -30 "$work/logs/fetch.log" >&2; exit 1; }
if has linux-x64 || has linux-arm64; then
  CARGO_HOME="$cache/cargo" STELLA_HEAVY_LEASE=0 cargo fetch --locked --manifest-path "$engine/gst-aac/Cargo.toml" >>"$work/logs/fetch.log" 2>&1 || { tail -30 "$work/logs/fetch.log" >&2; exit 1; }
fi
hermes_dir() { [ "$1" = linux-arm64 ] && echo "$work/hermes/arm64" || echo "$work/hermes/x64"; }
for p in linux-x64 "${platforms[@]}"; do
  "$bun" "$engine/jsvm/hermes/build-hermes.ts" --target "$(triple_of "$p")" --cache "$(hermes_dir "$p")" --fetch-only 2>/dev/null
done
for p in "${platforms[@]}"; do
  angle="${p/win-/win32-}"
  STELLA_ANGLE_CACHE="$cache/angle" "$bun" "$engine/webgl/angle/fetch.mjs" "$cache/angle/$angle" "$angle" >/dev/null
done

# mbx queues compilers by memory, across the containers (they share its store): the last crate takes up to 7.5 GB per
# platform, so four of them need about 30 GB. Less and they wait for each other; what others use now is left alone.
available="$(awk '/MemAvailable/ { print int($2 / 1048576) - 6 }' /proc/meminfo)"
build_memory="${MBX_SCHEDULER_MEMORY:-$((available > 40 ? 40 : available < 12 ? 12 : available))GiB}"

# --- the containers ---------------------------------------------------------
# Paths inside are GitHub's own. Rust and C++ record source paths in what they build, so this keeps this machine's
# (and its user's name) out of the binaries, and the output comparable with GitHub's.
gh=/home/runner/work/stella/stella
in_container() { # <platform> <step>
  local p="$1" arch=x64 image="$cross" home
  [ "$p" = linux-arm64 ] && arch=arm64
  [ "$p" = linux-x64 ] && image="$base"
  home="/home/runner/.cache/stella-linux-compat"
  mkdir -p "$work/target/$p"
  docker run --rm --init --user "$(id -u):$(id -g)" -e HOME=/tmp/home -w "$gh/packages/desktop-rune/engine" \
    -v "$src:$gh:ro" -v "$work/target/$p:$gh/packages/desktop-rune/engine/target" \
    -v "$here/in-container.sh:/opt/in-container.sh:ro" -v "$bun:/usr/local/bin/bun:ro" -v "$mbx:/usr/local/bin/mbx:ro" \
    -v "$cache/cargo:$home/$arch/cargo" -v "$cache/rustup:$home/$arch/rustup" -v "$cache/angle:$home/$arch/angle" \
    -v "$work/hermes/$arch:$home/$arch/hermes" $([ "$arch" = arm64 ] && echo "-v $work/hermes/x64:$home/x64/hermes") \
    -v "$work/mbx:/home/runner/work/_temp/mbx-store" $([ -n "$cross" ] && [ "$image" = "$cross" ] && echo "-v $xwin:/opt/xwin:ro") \
    -e PLATFORM="$p" -e TARGET="$(triple_of "$p")" -e PROFILE="$profile" -e FEATURES="$features" -e JOBS="$jobs" -e STEP="$2" \
    -e CARGO_ARGS="$cargo_args" -e EXTRA_RUSTFLAGS="${EXTRA_RUSTFLAGS:-}" -e STELLA_XWIN=/opt/xwin -e X64_HERMES="$home/x64/hermes" \
    -e CARGO_HOME="$home/$arch/cargo" -e RUSTUP_HOME="$home/$arch/rustup" -e CARGO_NET_OFFLINE=true \
    -e CARGO_TARGET_DIR="$gh/packages/desktop-rune/engine/target" \
    -e STELLA_HERMES_CACHE="$home/$arch/hermes" -e STELLA_ANGLE_CACHE="$home/$arch/angle" \
    -e MBX_CACHE_DIR=/home/runner/work/_temp/mbx-store -e MBX_CACHE_LINKS=1 -e MBX_EAGER_INCREMENTAL=0 -e MBX_SHARED_INCREMENTAL=0 \
    -e MBX_GC_MAX_TOTAL_SIZE="${MBX_GC_MAX_TOTAL_SIZE:-40GiB}" -e MBX_SCHEDULER_MEMORY="$build_memory" \
    "$image" /bin/bash "${@:3}" /opt/in-container.sh
}

# The pinned Rust, once for every platform (rustup serves both cache paths from one directory).
channel="$(sed -n 's/^channel = "\(.*\)"/\1/p' "$engine/rust-toolchain.toml")"
if [ ! -f "$cache/rustup/.engine-$channel" ]; then
  docker run --rm --init --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CARGO_HOME=/c/cargo -e RUSTUP_HOME=/c/rustup \
    -v "$cache/cargo:/c/cargo" -v "$cache/rustup:/c/rustup" "$base" bash -euo pipefail -c '
      export PATH="$CARGO_HOME/bin:$PATH"
      command -v rustup >/dev/null || curl --proto "=https" --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none
      rustup toolchain install "$1" --profile minimal --component rustfmt --component clippy
      rustup target add --toolchain "$1" wasm32-unknown-unknown x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu x86_64-pc-windows-msvc aarch64-pc-windows-msvc
    ' rust "$channel"
  touch "$cache/rustup/.engine-$channel"
fi

# Hermes: the x64 one first, because the others compile their bytecode with its hermesc.
hermes_seconds() { cat "$work/logs/$1.hermes.seconds" 2>/dev/null || echo 0; }
build_hermes() { # <platform>
  local start; start="$(now)"
  in_container "$1" hermes >"$work/logs/$1.hermes.log" 2>&1 || { tail -40 "$work/logs/$1.hermes.log" >&2; echo "[engines] Hermes failed for $1 ($work/logs/$1.hermes.log)" >&2; return 1; }
  since "$start" >"$work/logs/$1.hermes.seconds"
  say "hermes $1: $(hermes_seconds "$1") s, load $(load)"
}
case ",$features," in *,hermes,*)
  build_hermes linux-x64
  waits=()
  for p in "${platforms[@]}"; do [ "$p" = linux-x64 ] || { build_hermes "$p" & waits+=($!); }; done
  for w in ${waits[@]+"${waits[@]}"}; do wait "$w"; done ;;
esac

# --- the engine -------------------------------------------------------------
newest_glibc() {
  readelf -V -W "$1" | sed -n 's/.*Name: GLIBC_\([0-9.]*\) *Flags: \([A-Za-z]*\).*/\1 \2/p' | awk '$2 != "WEAK" { print $1 }' | sort -Vu | tail -1
}
# Nothing of this machine may be in what ships: its home folder, its user's name or its own name (8- and 16-bit text).
no_traces() { # <file>
  local text word found=0
  text="$(mktemp)"
  { strings -a "$1"; strings -a -el "$1"; } >"$text"
  if grep -m3 -F "$HOME" "$text" >&2; then found=1; fi
  for word in "$(id -un)" "$(uname -n)"; do
    [ "$word" = runner ] || ! grep -m3 -w -F -- "$word" "$text" >&2 || found=1
  done
  rm -f "$text"
  [ "$found" = 0 ] || { echo "[engines] $1 names this machine, its user or the home folder (above)" >&2; return 1; }
}
build_engine() { # <platform>
  local p="$1" start before name file seconds newest floor bytes gzipped manifest cc linker windows=""
  before="$(load)"; start="$(now)"
  in_container "$p" engine >"$work/logs/$p.engine.log" 2>&1 || { tail -60 "$work/logs/$p.engine.log" >&2; echo "[engines] the engine failed for $p ($work/logs/$p.engine.log)" >&2; return 1; }
  seconds="$(since "$start")"
  say "engine $p: $seconds s, load $before -> $(load)"
  file="$work/target/$p/$(triple_of "$p")/$profile/stella-engine$(exe_of "$p")"
  name="stella-engine-$p$(exe_of "$p")"
  case "$p" in
    linux-*)
      newest="$(newest_glibc "$file")"; floor="$(cat "$engine/linux-build/glibc-floor")"
      [ -n "$newest" ] && [ "$(printf '%s\n%s\n' "$newest" "$floor" | sort -V | tail -1)" = "$floor" ] || { echo "[engines] $p needs glibc '$newest', newer than the $floor floor" >&2; return 1; }
      say "engine $p: needs glibc $newest (floor $floor)"
      cc="$(docker run --rm "$([ "$p" = linux-x64 ] && echo "$base" || echo "$cross")" "$([ "$p" = linux-x64 ] && echo gcc || echo aarch64-linux-gnu-gcc)" --version | head -1)"
      linker="$(readelf -p .comment "$file" | sed -n 's/.*Linker: //p')" # rust-lld on x64; GNU ld, which leaves no name, on arm64
      [ -n "$linker" ] || linker="$(docker run --rm "$cross" aarch64-linux-gnu-ld --version | head -1)" ;;
    win-*)
      python3 -I "$src/packages/desktop-rune/scripts/ci/windows-imports.py" "$file" >"$work/logs/$p.imports.log" || { cat "$work/logs/$p.imports.log" >&2; return 1; }
      cc="$(docker run --rm "$cross" clang-cl --version | head -1)"
      linker="rust-lld of the Rust toolchain"
      windows=1 ;;
  esac
  no_traces "$file" || return 1
  cp "$file" "$out/$name"
  (cd "$out" && sha256sum "$name" >"$name.sha256")
  bytes="$(stat -c %s "$out/$name")"
  gzipped="$(gzip -9 -c "$out/$name" | wc -c)"
  manifest="$(ls -d "$(hermes_dir "$p")/$(triple_of "$p")"-*/manifest.json 2>/dev/null | head -1)"
  P="$p" PROFILE_="$profile" FEATURES_="$features" VERSION_="$version" BYTES="$bytes" GZIP_="$gzipped" SECONDS_="$seconds" HERMES_S="$(hermes_seconds "$p")" SHA_="$sha" DIRTY="$dirty" \
    CC_="$cc" LINKER_="$linker" MANIFEST="$manifest" MSVC="$([ -n "$windows" ] && echo "$msvc")" SDK="$([ -n "$windows" ] && echo "$sdk")" LOAD="$before" \
    RUSTC="$(docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -v "$cache/cargo:/c/cargo" -v "$cache/rustup:/c/rustup" -e CARGO_HOME=/c/cargo -e RUSTUP_HOME=/c/rustup "$base" /c/cargo/bin/rustc "+$channel" --version)" \
    node -e '
      const e = process.env, h = e.MANIFEST ? JSON.parse(require("fs").readFileSync(e.MANIFEST, "utf8")) : null;
      console.log(JSON.stringify({ platform: e.P, profile: e.PROFILE_, features: e.FEATURES_, engineVersion: e.VERSION_, bytes: +e.BYTES, gzip: +e.GZIP_,
        buildSeconds: Math.round(+e.SECONDS_), sha: e.SHA_, ...(e.DIRTY === "true" ? { uncommittedChanges: true } : {}), hermesSeconds: Math.round(+e.HERMES_S), loadAtStart: +e.LOAD, machine: "our Linux machine",
        toolchain: { rustc: e.RUSTC, cc: e.CC_, linker: e.LINKER_, ...(h ? { hermes: h.srcHead, hermesCompiler: h.compiler } : {}), ...(e.MSVC ? { msvcRuntime: e.MSVC, windowsSdk: e.SDK } : {}) } }));
    ' >"$out/$name.json"
  cat "$out/$name.json"
}
start_all="$(now)"
waits=()
for p in "${platforms[@]}"; do build_engine "$p" & waits+=($!); done
failed=0
for w in "${waits[@]}"; do wait "$w" || failed=1; done
say "engines built in $(since "$start_all") s, load $(load); $out"
exit $failed