#!/bin/bash
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
pkg="$here/stella-desktop-bin"
releases="https://dl.stella.sh/launcher"
push=0
version=""
for arg in "$@"; do
  case "$arg" in
    --push) push=1 ;;
    [0-9]*) version="$arg" ;;
    *) echo "usage: $0 [version] [--push]" >&2; exit 64 ;;
  esac
done
[ -n "$version" ] || version="$(curl -fsSL "$releases/stable/VERSION" | tr -d '[:space:]')"
case "$version" in '' | *[!0-9]*) echo "bad launcher version: '$version'" >&2; exit 1 ;; esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
sums="$tmp/SHA256SUMS"
if ! curl -fsSL "$releases/releases/$version/SHA256SUMS" -o "$sums"; then
  echo "launcher/releases/$version/ isn't published (only launchers published since the" >&2
  echo "versioned copies were added to build-launchers.yml have one)." >&2
  exit 1
fi
sum_of() { awk -v n="$1" '{ f = $2; sub(/^\*/, "", f); if (f == n) { print $1; exit } }' "$sums"; }
x64="$(sum_of stella-launcher-linux-x64)"
arm64="$(sum_of stella-launcher-linux-arm64)"
[ -n "$x64" ] && [ -n "$arm64" ] || { echo "SHA256SUMS for $version lacks a Linux launcher" >&2; exit 1; }

curl -fsSL "$releases/releases/$version/stella-launcher-linux-x64" -o "$tmp/launcher"
[ "$(sha256sum "$tmp/launcher" | cut -d' ' -f1)" = "$x64" ] || { echo "x64 launcher doesn't match SHA256SUMS" >&2; exit 1; }
chmod +x "$tmp/launcher"
said="$("$tmp/launcher" --version 2>/dev/null || true)"
[ -z "$said" ] || [ "$said" = "$version" ] || { echo "the launcher says $said, not $version" >&2; exit 1; }

# Arch's openssl is 4.x; OpenSSL 3's libcrypto.so.3 comes from openssl-3. Make
# sure depends names whichever one this launcher links.
if command -v readelf >/dev/null; then
  crypto="$(readelf -d "$tmp/launcher" | sed -n 's/.*Shared library: \[\(libcrypto\.so[.0-9]*\)\].*/\1/p')"
  case "$crypto" in
    '') want="" ;;
    libcrypto.so.3) want=openssl-3 ;;
    libcrypto.so.4) want=openssl ;;
    *) echo "the launcher links $crypto: put its package in depends (PKGBUILD) and here" >&2; exit 1 ;;
  esac
  if [ -n "$want" ] && ! (. "$pkg/PKGBUILD" && printf '%s\n' "${depends[@]}") | grep -qx "$want"; then
    echo "the launcher links $crypto, but PKGBUILD's depends lacks '$want'" >&2
    exit 1
  fi
fi

repo="$(git -C "$here" rev-parse --show-toplevel)"
git -C "$repo" fetch -q origin master
commit="$(git -C "$repo" rev-parse origin/master)"
raw="https://raw.githubusercontent.com/stella-sh/stella/$commit"
curl -fsSL "$raw/packages/desktop/build/icon.png" -o "$tmp/icon.png"
curl -fsSL "$raw/LICENSE" -o "$tmp/LICENSE"
icon="$(sha256sum "$tmp/icon.png" | cut -d' ' -f1)"
license="$(sha256sum "$tmp/LICENSE" | cut -d' ' -f1)"
wrapper="$(sha256sum "$pkg/stella-desktop.sh" | cut -d' ' -f1)"
desktop="$(sha256sum "$pkg/stella-desktop.desktop" | cut -d' ' -f1)"

old="$(sed -n 's/^pkgver=//p' "$pkg/PKGBUILD")"
sed -i \
  -e "s/^pkgver=.*/pkgver=$version/" \
  -e "s/^_commit=.*/_commit=$commit/" \
  -e "s/^sha256sums_x86_64=.*/sha256sums_x86_64=('$x64')/" \
  -e "s/^sha256sums_aarch64=.*/sha256sums_aarch64=('$arm64')/" \
  "$pkg/PKGBUILD"
[ "$old" = "$version" ] || sed -i "s/^pkgrel=.*/pkgrel=1/" "$pkg/PKGBUILD"
python3 - "$pkg/PKGBUILD" "$icon" "$license" "$wrapper" "$desktop" <<'PY'
import re, sys
path, *sums = sys.argv[1:]
text = open(path).read()
block = "sha256sums=(" + "\n            ".join(f"'{s}'" for s in sums) + ")"
text, n = re.subn(r"^sha256sums=\([^)]*\)", block, text, count=1, flags=re.M)
assert n == 1, "sha256sums=() not found"
open(path, "w").write(text)
PY

if command -v makepkg >/dev/null; then
  (cd "$pkg" && makepkg --printsrcinfo > .SRCINFO)
else
  echo "makepkg isn't installed; regenerate .SRCINFO on Arch (makepkg --printsrcinfo > .SRCINFO)" >&2
  exit 1
fi
echo "stella-desktop-bin: $old -> $version-$(sed -n 's/^pkgrel=//p' "$pkg/PKGBUILD") (icon/LICENSE @ ${commit:0:12})"

if [ "$push" = 1 ]; then
  aur="$tmp/aur"
  export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/aur_stella -o IdentitiesOnly=yes"
  git clone -q ssh://aur@aur.archlinux.org/stella-desktop-bin.git "$aur"
  cp "$pkg/PKGBUILD" "$pkg/.SRCINFO" "$pkg/stella-desktop.sh" "$pkg/stella-desktop.desktop" \
     "$pkg/stella-desktop-bin.install" "$aur/"
  git -C "$aur" add -A
  if git -C "$aur" diff --cached --quiet; then
    echo "The AUR already has this."
  else
    git -C "$aur" -c user.name="FROMYOU, LLC" -c user.email=contact@fromyou.ai \
      commit -q -m "Update to $version-$(sed -n 's/^pkgrel=//p' "$pkg/PKGBUILD")"
    git -C "$aur" push -q origin HEAD:master
    echo "Pushed to https://aur.archlinux.org/packages/stella-desktop-bin"
  fi
fi
