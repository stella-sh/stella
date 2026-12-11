#!/usr/bin/env bash
set -euo pipefail

dest="${STELLA_VERIFY_SWAY_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/stella-verify/sway}"

sway_at=$(command -v sway || true)
[[ -z "$sway_at" && -x "$dest/usr/bin/sway" ]] && sway_at="$dest/usr/bin/sway"
grim_at=$(command -v grim || true)
[[ -z "$grim_at" && -x "$dest/usr/bin/grim" ]] && grim_at="$dest/usr/bin/grim"
if [[ -n "$sway_at" && -n "$grim_at" ]]; then
  echo "$sway_at"
  exit 0
fi
pkgs=()
[[ -z "$sway_at" ]] && pkgs+=(sway wlroots0.20 libliftoff)
[[ -z "$grim_at" ]] && pkgs+=(grim)

if ! command -v pacman >/dev/null 2>&1; then
  echo "No sway, and this is not an Arch-based system: install your distro's sway package." >&2
  exit 1
fi

arch=$(uname -m)
mapfile -t servers < <(grep -hE '^\s*Server\s*=' /etc/pacman.d/mirrorlist 2>/dev/null | sed -E 's/^\s*Server\s*=\s*//' | head -5)
servers+=("https://geo.mirror.pkgbuild.com/\$repo/os/\$arch")

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/root"
[[ -d "$dest/usr" ]] && cp -a "$dest/usr" "$tmp/root/"

for pkg in "${pkgs[@]}"; do
  info=$(LC_ALL=C pacman -Si "$pkg" 2>/dev/null) || { echo "pacman knows no $pkg package." >&2; exit 1; }
  version=$(awk -F': ' '/^Version/{print $2; exit}' <<<"$info")
  repo=$(awk -F': ' '/^Repository/{print $2; exit}' <<<"$info")
  file="${pkg}-${version}-${arch}.pkg.tar.zst"
  # A version with an epoch (1:1.12-4) keeps it in the file name.
  got=""
  for server in "${servers[@]}"; do
    url="${server//\$repo/$repo}"
    url="${url//\$arch/$arch}/$file"
    if curl -fsSL --max-time 120 -o "$tmp/$file" "$url"; then got=1; break; fi
  done
  [[ -n "$got" ]] || { echo "Could not download $file from the pacman mirrors." >&2; exit 1; }
  bsdtar -xf "$tmp/$file" -C "$tmp/root" --exclude '.*' --exclude 'usr/share/man/*'
done

for bin in sway grim; do
  [[ -x "$tmp/root/usr/bin/$bin" ]] || continue
  missing=$(LD_LIBRARY_PATH="$tmp/root/usr/lib" ldd "$tmp/root/usr/bin/$bin" | grep "not found" || true)
  if [[ -n "$missing" ]]; then
    echo "Unpacked $bin is missing libraries: $(tr -s ' ' <<<"$missing" | tr '\n' ';')" >&2
    exit 1
  fi
done
mkdir -p "$(dirname "$dest")"
rm -rf "$dest"
mv "$tmp/root" "$dest"
echo "${sway_at:-$dest/usr/bin/sway}"
