#!/bin/bash
# Builds the desktop engine (stella-engine) for both kinds of Mac on an Apple silicon Mac, from a commit, as
# .github/workflows/build-rune-engine.yml does on GitHub's: same Rust, profile, features and macOS SDK. The Linux and
# Windows engines are build-engines.sh beside this, on a Linux machine.
#
#   packages/desktop-rune/scripts/local-build/build-engines-mac.sh [--commit <commit>] [--out <dir>] [--sign] [<platform>...]
#
# Platforms: darwin-arm64 darwin-x64 (default: both, in one cargo run: the last step of each is mostly one thread). For each: <out>/stella-engine-<platform>, its
# .sha256 and its .json. Needs Xcode, the Command Line Tools' macOS 15.5 SDK, cmake, ninja, bun, node and git with access
# to the private Rune and Hermes repositories.
#
#   --commit <commit>  what to build (default HEAD of this checkout)
#   --out <dir>        default <cache>/out/<engine version>
#   --sign             also the signed app, stella-engine-<platform>.zip (scripts/ci/mac-engine-app.sh), with the Developer
#                      ID in the login keychain. Never touches the keychain search list; stops if macOS would have to ask.
#
# Kept between runs in STELLA_LOCAL_ENGINE_CACHE (default ~/.cache/stella-local-engine): the source, Hermes and a target
# directory with this engine's files only (prune-target.mjs), so a later build compiles only what changed.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
cache="${STELLA_LOCAL_ENGINE_CACHE:-$HOME/.cache/stella-local-engine}"
features="${ENGINE_FEATURES:-hermes}"
team=7UVYHQ763X
commit=HEAD out="" sign="" platforms=()
usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//' >&2; exit 64; }
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) commit="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --sign) sign=1; shift ;;
    darwin-arm64 | darwin-x64) platforms+=("$1"); shift ;;
    *) usage ;;
  esac
done
[ ${#platforms[@]} -gt 0 ] || platforms=(darwin-arm64 darwin-x64)
[ "$(uname -s) $(uname -m)" = "Darwin arm64" ] || { echo "[engines] this builds on an Apple silicon Mac" >&2; exit 1; }
sha="$(git -C "$repo" rev-parse --verify "$commit^{commit}")"

# The machine's shared lane for heavy builds, where there is one: the whole run is one lease.
lane="$HOME/.stella/shell-shims/heavy/stella-heavy"
if [ -z "${STELLA_HEAVY_LEASE_HELD:-}" ] && [ -f "$lane" ]; then
  exec perl "$lane" run --name "engine builds (${platforms[*]})" -- "$0" --commit "$sha" ${out:+--out "$out"} ${sign:+--sign} "${platforms[@]}"
fi

# The SDK GitHub's machines build with. An app linked against 26 picks up macOS 26's window and control styling.
sdk=15.5
export SDKROOT="/Library/Developer/CommandLineTools/SDKs/MacOSX$sdk.sdk"
[ -d "$SDKROOT" ] || { echo "[engines] no $SDKROOT: install the Command Line Tools that have it, or build on GitHub" >&2; exit 1; }

mkdir -p "$cache"
lock="$cache/mac.lock"
until shlock -f "$lock" -p $$; do echo "[engines] waiting for another engine build here"; sleep 20; done
trap 'rm -f "$lock"' EXIT
say() { echo "[engines $(date +%H:%M:%S)] $*"; }
load() { sysctl -n vm.loadavg | awk '{ print $2 }'; }

src="$cache/src"
[ -d "$src/.git" ] || git init -q "$src"
# Only files that differ are rewritten, so cargo's own record of what is unchanged stays good.
git -C "$src" fetch -q --depth 1 "file://$(cd "$repo" && cd "$(git rev-parse --git-common-dir)" && pwd -P)" "$sha"
git -C "$src" checkout -q -f --detach FETCH_HEAD
git -C "$src" clean -fdq -- packages/desktop-rune
version="$(cd "$repo" && node scripts/engine-version.mjs "$sha")"
out="${out:-$cache/out/$version}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
engine="$src/packages/desktop-rune/engine"
say "engine $version from ${sha:0:12}: ${platforms[*]}, load $(load)"

# rustc and clang write source paths into what they build: GitHub's home folder instead of this one.
remap="--remap-path-prefix=$HOME=/Users/runner"
export CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS="$remap" CARGO_TARGET_X86_64_APPLE_DARWIN_RUSTFLAGS="$remap"
export CFLAGS="-ffile-prefix-map=$HOME=/Users/runner" CXXFLAGS="-ffile-prefix-map=$HOME=/Users/runner"
export STELLA_HERMES_CACHE="$cache/hermes-mac-sdk$sdk" CARGO_NET_GIT_FETCH_WITH_CLI=true
channel="$(sed -n 's/^channel = "\(.*\)"/\1/p' "$engine/rust-toolchain.toml")"
cargo="$HOME/.cargo/bin/cargo"
"$HOME/.cargo/bin/rustup" target add --toolchain "$channel" aarch64-apple-darwin x86_64-apple-darwin >/dev/null 2>&1

no_traces() { # <file>
  local name
  for name in "$HOME" "$(id -un)" "$(id -F)" "$(scutil --get ComputerName)" "$(scutil --get LocalHostName)"; do
    [ -n "$name" ] || continue
    if [ "$(strings -a "$1" | grep -icF -- "$name" || true)" -gt 0 ]; then
      echo "[engines] $1 holds this Mac's name, its user's or the home folder" >&2
      return 1
    fi
  done
}

free="$(df -g "$cache" | awk 'NR == 2 { print $4 }')"
[ "$free" -ge 14 ] || { echo "[engines] only $free GB free on this Mac" >&2; exit 1; }
cd "$engine"
before="$(load)" start=$(date +%s) targets=()
for p in "${platforms[@]}"; do
  target=aarch64-apple-darwin
  [ "$p" = darwin-x64 ] && target=x86_64-apple-darwin
  targets+=(--target "$target")
  bun jsvm/hermes/build-hermes.ts --target "$target" --jobs 10 >/dev/null
done
hermes=$(date +%s)
"$cargo" build --locked --profile dist "${targets[@]}" --target-dir "$cache/target-mac" --features "$features" \
  --message-format json-render-diagnostics >"$cache/target-mac.json"
end=$(date +%s)
say "Hermes $((hermes - start)) s, engines $((end - hermes)) s, load $before -> $(load)"

for p in "${platforms[@]}"; do
  target=aarch64-apple-darwin arch=arm64
  [ "$p" = darwin-x64 ] && target=x86_64-apple-darwin arch=x86_64
  name="stella-engine-$p"
  cp "$cache/target-mac/$target/dist/stella-engine" "$out/$name"
  cd "$out"
  [ "$(lipo -archs "$name")" = "$arch" ] || { echo "[engines] $name is $(lipo -archs "$name")" >&2; exit 1; }
  [ "$(vtool -show-build "$name" | awk '$1 == "sdk" { print $2 }')" = "$sdk" ] || { echo "[engines] $name isn't linked against SDK $sdk" >&2; exit 1; }
  no_traces "$name"
  shasum -a 256 "$name" > "$name.sha256"
  P="$p" F="$features" V="$version" B="$(stat -f %z "$name")" G="$(gzip -9 -c "$name" | wc -c | tr -d ' ')" S=$((end - hermes)) H=$((hermes - start)) SHA="$sha" L="$before" SDK="$sdk" \
    RUSTC="$("$HOME/.cargo/bin/rustup" run "$channel" rustc --version)" CC="$(clang --version | head -1)" node -e '
      const e = process.env;
      console.log(JSON.stringify({ platform: e.P, profile: "dist", features: e.F, engineVersion: e.V, bytes: +e.B, gzip: +e.G, buildSeconds: +e.S, sha: e.SHA,
        hermesSeconds: +e.H, loadAtStart: +e.L, machine: "our Mac", toolchain: { rustc: e.RUSTC, cc: e.CC, macosSdk: e.SDK } }));' > "$name.json"
done

if [ -n "$sign" ]; then
  # By hash: the same certificate can be listed twice under one name.
  id="$(security find-identity -v -p codesigning | sed -n "s/^ *[0-9]*) \([0-9A-F]\{40\}\) \"Developer ID Application: .*($team)\"$/\1/p" | head -1)"
  [ -n "$id" ] || { echo "[engines] no Developer ID of team $team in the keychain" >&2; exit 1; }
  pairs=(); for p in "${platforms[@]}"; do pairs+=("$p=$out/stella-engine-$p"); done
  env -u APPLE_CERTIFICATE APPLE_SIGNING_HASH="$id" APPLE_SIGNING_KEYCHAIN="$HOME/Library/Keychains/login.keychain-db" RUNNER_TEMP="$cache/app" \
    "$here/../ci/mac-engine-app.sh" "$version" "$out" "${pairs[@]}" >/dev/null
  for p in "${platforms[@]}"; do
    (cd "$out" && shasum -a 256 "stella-engine-$p.zip" > "stella-engine-$p.zip.sha256")
    echo "{\"platform\":\"$p\",\"engineVersion\":\"$version\",\"signed\":\"developer-id\",\"sha\":\"$sha\"}" > "$out/stella-engine-$p.zip.json"
  done
  say "signed"
fi
triples=(); for t in "${targets[@]}"; do [ "$t" = --target ] || triples+=("$t"); done
node "$here/prune-target.mjs" "$cache/target-mac" dist "$cache/target-mac.json" "$version" "${triples[@]}" || true
cat "$out"/*.sha256
say "$out"