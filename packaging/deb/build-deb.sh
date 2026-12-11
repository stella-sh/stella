#!/bin/bash
# Builds stella-desktop_<version>_<arch>.deb around a released Linux launcher, for
# Ubuntu, Debian, Mint, Pop!_OS and the rest: opened from the browser's
# downloads it installs in the App Center (or Software), which also installs
# what Stella's engine needs (WebKitGTK 4.1 and the rest), so no terminal.
#
#   packaging/deb/build-deb.sh <launcher binary> <launcher version> <x64|arm64> <out.deb>
#
# Same layout as the AUR package (packaging/aur): the launcher can't update
# /usr, so the wrapper runs the per-user copy it keeps updated once that is as
# new. Plain ar and tar, so it builds anywhere, dpkg or not.
set -euo pipefail

[ $# -eq 4 ] || { echo "usage: $0 <launcher binary> <launcher version> <x64|arm64> <out.deb>" >&2; exit 64; }
binary="$1" version="$2" arch="$3" out="$(realpath -m "$4")"
case "$version" in '' | *[!0-9]*) echo "bad launcher version: '$version'" >&2; exit 1 ;; esac
case "$arch" in
  x64) deb_arch=amd64 ;;
  arm64) deb_arch=arm64 ;;
  *) echo "bad arch: '$arch' (x64 or arm64)" >&2; exit 1 ;;
esac
[ -x "$binary" ] || { echo "$binary isn't an executable launcher" >&2; exit 1; }

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
shared="$repo/packaging/aur/stella-desktop-bin"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
root="$work/root"

install -Dm755 "$binary" "$root/usr/lib/stella-desktop/stella-launcher"
install -Dm755 "$shared/stella-desktop.sh" "$root/usr/bin/stella-desktop"
install -Dm644 "$shared/stella-desktop.desktop" "$root/usr/share/applications/stella-desktop.desktop"
install -Dm644 "$repo/packages/desktop/build/icon.png" "$root/usr/share/pixmaps/stella-desktop.png"
install -Dm644 "$repo/LICENSE" "$root/usr/share/doc/stella-desktop/copyright"

installed_kb="$(du -sk "$root" | cut -f1)"
# The newest glibc the launcher links against, or the engine's floor if that's newer (the engine
# comes later, from the app bundle, built on Ubuntu 22.04 by packages/desktop-rune/engine/linux-build): an
# older system refuses the package instead of installing a Stella that can't start.
glibc="$(grep -ao 'GLIBC_[0-9][0-9.]*' "$binary" | sed 's/^GLIBC_//' | sort -uV | tail -1)"
[ -n "$glibc" ] || { echo "$binary names no glibc version" >&2; exit 1; }
glibc="$(printf '%s\n%s\n' "$glibc" "$(cat "$repo/packages/desktop-rune/engine/linux-build/glibc-floor")" | sort -V | tail -1)"
mkdir -p "$work/control"
# t64 packages (Ubuntu 24.04 and later) provide the plain names used here.
cat > "$work/control/control" <<EOF
Package: stella-desktop
Version: $version
Architecture: $deb_arch
Maintainer: FROMYOU, LLC <contact@fromyou.ai>
Installed-Size: $installed_kb
Depends: libc6 (>= $glibc), libwebkit2gtk-4.1-0, libgtk-3-0, libsecret-1-0, libssl3, libxkbcommon-x11-0, git, curl, unzip, ca-certificates, libnss3, libasound2, libcups2, libgbm1, libatk-bridge2.0-0, libxcomposite1, libxdamage1, libxrandr2
Recommends: gstreamer1.0-plugins-good, gstreamer1.0-libav, xdg-utils
Section: utils
Priority: optional
Homepage: https://stella.sh
Description: Stella, the easy AI assistant for your computer
 Use your ChatGPT, Claude or Gemini plan, or Stella's own models, to get
 things done on your computer. On first start Stella downloads the rest of
 itself into ~/.local/share/stella and keeps itself up to date there.
EOF
(cd "$root" && find . -type f ! -path './DEBIAN/*' -printf '%P\0' | sort -z | xargs -0 md5sum) > "$work/control/md5sums"

tarball() { tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -C "$1" -cJf "$2" .; }
tarball "$work/control" "$work/control.tar.xz"
tarball "$root" "$work/data.tar.xz"
printf '2.0\n' > "$work/debian-binary"
mkdir -p "$(dirname "$out")"
rm -f "$out"
(cd "$work" && ar rcD "$out" debian-binary control.tar.xz data.tar.xz)
echo "Built $out"
