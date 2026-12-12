#!/bin/bash
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
want=all out="" upload=0
while [ $# -gt 0 ]; do
  case "$1" in
    x64 | arm64 | all) want="$1" ;;
    --out) out="$2"; shift ;;
    --upload) upload=1 ;;
    *) echo "usage: $0 [x64|arm64|all] [--out <dir>] [--upload]" >&2; exit 64 ;;
  esac
  shift
done
out="${out:-$(mktemp -d)}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
. "$here/versions"
GLIBC_FLOOR="$(cat "$repo/packages/desktop-rune/engine/linux-build/glibc-floor")"

runtime="${CONTAINER_RUNTIME:-}"
if [ -z "$runtime" ]; then
  if command -v docker >/dev/null; then runtime=docker; elif command -v podman >/dev/null; then runtime=podman; else
    echo "[git-runtime] needs docker or podman" >&2; exit 1
  fi
fi

src="${STELLA_GIT_RUNTIME_SOURCES:-$HOME/.cache/stella-git-runtime/sources}"
mkdir -p "$src"
fetch() {
  local file="$1" sha="$2" url="$3"
  if [ ! -f "$src/$file" ] || [ "$(sha256sum "$src/$file" | cut -d' ' -f1)" != "$sha" ]; then
    curl -fsSL --retry 3 -o "$src/$file.partial" "$url"
    mv "$src/$file.partial" "$src/$file"
  fi
  [ "$(sha256sum "$src/$file" | cut -d' ' -f1)" = "$sha" ] || { echo "[git-runtime] $file: SHA-256 mismatch" >&2; exit 1; }
}
fetch "git-$GIT_VERSION.tar.xz" "$GIT_SHA256" "https://www.kernel.org/pub/software/scm/git/git-$GIT_VERSION.tar.xz"
fetch "zlib-$ZLIB_VERSION.tar.gz" "$ZLIB_SHA256" "https://zlib.net/zlib-$ZLIB_VERSION.tar.gz"
fetch "openssl-$OPENSSL_VERSION.tar.gz" "$OPENSSL_SHA256" "https://github.com/openssl/openssl/releases/download/openssl-$OPENSSL_VERSION/openssl-$OPENSSL_VERSION.tar.gz"
fetch "curl-$CURL_VERSION.tar.xz" "$CURL_SHA256" "https://curl.se/download/curl-$CURL_VERSION.tar.xz"
cp "$here/versions" "$src/versions"

image="stella-git-runtime:$(sha256sum "$here/Dockerfile" | cut -c1-12)"
if ! "$runtime" image inspect "$image" >/dev/null 2>&1; then
  echo "[git-runtime] building $image (Ubuntu 22.04)"
  "$runtime" build --platform linux/amd64 -t "$image" -f "$here/Dockerfile" "$here"
fi
mount_opt=""
userns=()
[ "$runtime" = podman ] && mount_opt=":z" && userns=(--userns=keep-id)

newest_glibc() {
  python3 -I - "$1" <<'PY'
import re, subprocess, sys
out = subprocess.run(["readelf", "-V", "-W", sys.argv[1]], capture_output=True, text=True, check=True).stdout
needs = [m.group(1) for m in re.finditer(r"Name: GLIBC_([0-9.]+)\s+Flags: (\S+)", out) if m.group(2) != "WEAK"]
print(max(needs, key=lambda v: tuple(int(p) for p in v.split(".")), default=""))
PY
}
older_or_same() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$2" ]; }

case "$want" in all) arches=(x64 arm64) ;; *) arches=("$want") ;; esac
entries=()
for arch in "${arches[@]}"; do
  echo "[git-runtime] building git $GIT_VERSION for linux-$arch"
  "$runtime" run --rm --init --platform linux/amd64 ${userns[@]+"${userns[@]}"} --user "$(id -u):$(id -g)" \
    -e HOME=/tmp -e SRC=/src -v "$src:/src:ro$mount_opt" -v "$here:/recipe:ro$mount_opt" -v "$out:/out$mount_opt" \
    "$image" /recipe/inside.sh "$arch" /out
  archive="$out/git-$GIT_VERSION-linux-$arch.tar.gz"
  check="$(mktemp -d)"
  tar -xzf "$archive" -C "$check"
  for binary in "$check/bin/git" "$check/libexec/git-core/git-remote-http"; do
    newest="$(newest_glibc "$binary")"
    older_or_same "${newest:-0}" "$GLIBC_FLOOR" || { echo "[git-runtime] $binary needs GLIBC_$newest (floor $GLIBC_FLOOR)" >&2; exit 1; }
  done
  platform=linux/amd64
  [ "$arch" = arm64 ] && platform=linux/arm64
  "$runtime" run --rm --platform "$platform" -v "$check:/g:ro$mount_opt" docker.io/library/ubuntu:22.04 \
    sh -c '/g/bin/git --version && /g/bin/git --exec-path && /g/bin/git init -q /tmp/r && cd /tmp/r && /g/bin/git -c user.name=t -c user.email=t@t commit -q --allow-empty -m t && /g/bin/git merge-tree --write-tree HEAD HEAD >/dev/null && echo merge-tree ok && test "$(/g/bin/git var GIT_CONFIG_SYSTEM)" = /etc/gitconfig && echo system config /etc/gitconfig'
  rm -rf "$check"
  sha="$(sha256sum "$archive" | cut -d' ' -f1)"
  key="git-runtime/objects/$sha.tar.gz"
  if [ "$upload" = 1 ]; then
    cache="public, max-age=31536000, immutable"
    if [ -n "${R2_ENDPOINT:-}" ] && [ -n "${R2_BUCKET:-}" ]; then
      aws s3 cp "$archive" "s3://$R2_BUCKET/$key" --endpoint-url "$R2_ENDPOINT" --content-type application/gzip \
        --cache-control "$cache" --only-show-errors
    else
      (cd "$repo" && bunx wrangler r2 object put "stella-files/$key" --file "$archive" --remote \
        --content-type application/gzip --cache-control "$cache")
    fi
    echo "[git-runtime] uploaded $key"
  fi
  entries+=("    Asset { key: \"linux-$arch\", url: \"/$key\", sha256: \"$sha\" },")
done
echo "[git-runtime] archives in $out; Linux GIT_ASSETS entries for launcher/supervisor/src/git_runtime.rs (GIT_VERSION \"$GIT_VERSION\"):"
for entry in "${entries[@]}"; do printf '%b\n' "$entry"; done