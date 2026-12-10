import { CATALOG_APPS } from "@stella/contracts/catalog-apps";
import { LAUNCHER_CHECKSUMS_URL, MAC_APP_ZIP, RELEASE_ASSETS, SITE_ORIGIN } from "@/lib/downloads";

export const INSTALL_SCRIPT = `#!/bin/sh
# Stella installer for macOS and Linux (x86_64 and arm64). ${SITE_ORIGIN}
# Windows: download from ${SITE_ORIGIN}/download or use ${SITE_ORIGIN}/install.ps1.
# iPhone and Android: the App Store and Google Play. Browser: ${SITE_ORIGIN}/chat.
# Optional: --from <guide>, the stella.sh guide (niche/slug) the command was copied from;
# --app <id>, the Stella App (from stella.sh/apps) to open at the first launch;
# --invite <code>, the Messages invite (stella.sh/i/<code>) to show at the first launch.
set -eu

guide=""
app=""
invite=""
while [ $# -gt 0 ]; do
  case "$1" in
    --from)
      if [ $# -ge 2 ]; then guide="$2"; shift; fi
      ;;
    --from=*) guide="\${1#--from=}" ;;
    --app)
      if [ $# -ge 2 ]; then app="$2"; shift; fi
      ;;
    --app=*) app="\${1#--app=}" ;;
    --invite)
      if [ $# -ge 2 ]; then invite="$2"; shift; fi
      ;;
    --invite=*) invite="\${1#--invite=}" ;;
  esac
  shift
done

# A guide is <niche>/<slug>: lowercase letters, digits and dashes, nothing else.
valid_guide() {
  niche="\${1%%/*}"
  slug="\${1#*/}"
  [ "$niche/$slug" = "$1" ] || return 1
  case "$slug" in */*) return 1 ;; esac
  case "$niche$slug" in *[!abcdefghijklmnopqrstuvwxyz0123456789-]*) return 1 ;; esac
  [ \${#niche} -ge 1 ] && [ \${#niche} -le 40 ] && [ \${#slug} -ge 1 ] && [ \${#slug} -le 100 ]
}
if [ -n "$guide" ] && ! valid_guide "$guide"; then
  guide=""
fi

# An App is one of the listed ids, nothing else.
case "$app" in
  ${CATALOG_APPS.map((a) => a.id).join("|")}) ;;
  *) app="" ;;
esac

# An invite code is 12 or 16 of a-z and 2-7, in lower case.
invite="$(printf '%s' "$invite" | tr 'A-Z' 'a-z')"
case "$invite" in
  *[!abcdefghijklmnopqrstuvwxyz234567]*) invite="" ;;
esac
case "\${#invite}" in
  12|16) ;;
  *) invite="" ;;
esac

# note_guide <launcher root>: hands the guide, the App and the invite to the launcher the way
# a browser download's address would (<root>/download-source), so Stella's first
# run knows which guide this install came from, which App to open and which
# invite to show. Nothing else is written.
note_guide() {
  [ -n "$guide" ] || [ -n "$app" ] || [ -n "$invite" ] || return 0
  mkdir -p "$1" 2>/dev/null || return 0
  query=""
  [ -z "$guide" ] || query="from=$guide"
  [ -z "$app" ] || query="\${query:+$query&}app=$app"
  [ -z "$invite" ] || query="\${query:+$query&}invite=$invite"
  printf '%s\\n' "${SITE_ORIGIN}/install.sh?$query" > "$1/download-source" 2>/dev/null || true
}

MAC_APP_ZIP="${MAC_APP_ZIP}"
LINUX_X64="${RELEASE_ASSETS.linux}"
LINUX_ARM64="${RELEASE_ASSETS["linux-arm64"]}"
CHECKSUMS="${LAUNCHER_CHECKSUMS_URL}"

die() {
  echo "stella-install: $1" >&2
  exit 1
}

have() {
  command -v "$1" >/dev/null 2>&1
}

tmpdir=""
staged=""
cleanup() {
  if [ -n "$staged" ]; then
    rm -f "$staged"
  fi
  if [ -n "$tmpdir" ]; then
    rm -rf "$tmpdir"
  fi
}
trap cleanup EXIT INT TERM

make_tmpdir() {
  tmpdir="$(mktemp -d 2>/dev/null || mktemp -d -t stella-install)"
  if [ -z "$tmpdir" ] || [ ! -d "$tmpdir" ]; then
    die "could not create a temporary directory."
  fi
}

download() {
  if ! curl -fL --progress-bar "$1" -o "$2"; then
    die "download failed: $1"
  fi
}

sha256_of() {
  if have sha256sum; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif have shasum; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    die "sha256sum or shasum is required to verify the download."
  fi
}

# verify <file> <published name>: compare against the published SHA256SUMS.
verify() {
  sums="$tmpdir/SHA256SUMS"
  if ! curl -fsSL "$CHECKSUMS" -o "$sums"; then
    die "download failed: $CHECKSUMS"
  fi
  expected="$(awk -v name="$2" '{ file = $2; sub(/^\\*/, "", file); if (file == name) { print $1; exit } }' "$sums")"
  if [ -z "$expected" ]; then
    die "$2 is missing from SHA256SUMS."
  fi
  if [ "$(sha256_of "$1")" != "$expected" ]; then
    die "$2 failed its checksum; try again."
  fi
}

# stella_app_or_none <path>: another app can be called Stella.app (the Atari 2600
# emulator is). Replace only Stella's own bundle; stop on anything else, or one
# whose identity can't be read, leaving it as it is.
stella_app_or_none() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    existing="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$1/Contents/Info.plist" 2>/dev/null)" || existing=""
    case "$existing" in
      com.stella.launcher|com.stella.app|com.stella.desktop) ;;
      *) die "$1 is a different app\${existing:+ ($existing)}; it was left as it is. Move or rename it, then run this again." ;;
    esac
  fi
}

install_macos() {
  apps="\${STELLA_APPS_DIR:-/Applications}"
  if ! { mkdir -p "$apps" 2>/dev/null && [ -w "$apps" ]; }; then
    apps="$HOME/Applications"
    mkdir -p "$apps" || die "could not create $apps."
  fi

  stella_app_or_none "$apps/Stella.app"
  make_tmpdir
  zip="$tmpdir/Stella-macos.zip"
  echo "Downloading Stella for macOS..."
  download "$MAC_APP_ZIP" "$zip"
  verify "$zip" Stella-macos.zip

  mkdir "$tmpdir/unpacked"
  ditto -x -k "$zip" "$tmpdir/unpacked" || die "could not unpack Stella-macos.zip."
  if [ ! -d "$tmpdir/unpacked/Stella.app" ]; then
    die "Stella-macos.zip does not contain Stella.app."
  fi
  stella_app_or_none "$apps/Stella.app"
  rm -rf "$apps/Stella.app" || die "could not replace $apps/Stella.app. Quit Stella and try again."
  ditto "$tmpdir/unpacked/Stella.app" "$apps/Stella.app" || die "could not write $apps/Stella.app."

  echo "Installed Stella to $apps/Stella.app"
  note_guide "$HOME/Library/Application Support/Stella"
  open "$apps/Stella.app"
}

# Stella's engine shows web pages with WebKitGTK 4.1 (the launcher draws its
# own window and needs only GTK); install it when it's missing. The engine plays
# video and audio through GStreamer, so the same install adds the GStreamer
# decoders (WebM, MP4, H.264, AAC) when it runs.
ensure_linux_libraries() {
  ldconfig_bin="$(command -v ldconfig || echo /sbin/ldconfig)"
  if [ ! -x "$ldconfig_bin" ] || "$ldconfig_bin" -p 2>/dev/null | grep -q "libwebkit2gtk-4.1.so.0"; then
    suggest_media_plugins
    return 0
  fi
  echo "Stella needs WebKitGTK 4.1. Installing it (this asks for your password)..."
  if have pacman; then
    sudo pacman -S --needed --noconfirm webkit2gtk-4.1 || die "could not install webkit2gtk-4.1."
    sudo pacman -S --needed --noconfirm gst-plugins-good gst-libav || true
  elif have apt-get; then
    sudo apt-get install -y libwebkit2gtk-4.1-0 || die "could not install libwebkit2gtk-4.1-0."
    sudo apt-get install -y gstreamer1.0-plugins-good gstreamer1.0-libav || true
  elif have dnf; then
    sudo dnf install -y webkit2gtk4.1 || die "could not install webkit2gtk4.1."
    sudo dnf install -y gstreamer1-plugins-good gstreamer1-plugin-libav || true
  elif have zypper; then
    sudo zypper --non-interactive install libwebkit2gtk-4_1-0 || die "could not install libwebkit2gtk-4_1-0."
    sudo zypper --non-interactive install gstreamer-plugins-good gstreamer-plugins-libav || true
  else
    die "install WebKitGTK 4.1 with your package manager, then run this again."
  fi
}

# Stella's engine draws through X11 (XWayland under Wayland) and loads
# libxkbcommon-x11 when it starts; without it the launcher keeps Electron.
ensure_engine_libraries() {
  ldconfig_bin="$(command -v ldconfig || echo /sbin/ldconfig)"
  [ -x "$ldconfig_bin" ] || return 0
  "$ldconfig_bin" -p 2>/dev/null | grep -q "libxkbcommon-x11.so" && return 0
  echo "Stella needs libxkbcommon-x11. Installing it (this asks for your password)..."
  if have pacman; then sudo pacman -S --needed --noconfirm libxkbcommon-x11 || true
  elif have apt-get; then sudo apt-get install -y libxkbcommon-x11-0 || true
  elif have dnf; then sudo dnf install -y libxkbcommon-x11 || true
  elif have zypper; then sudo zypper --non-interactive install libxkbcommon-x11-0 || true
  fi
}

# Without sudo: name the GStreamer decoders when they are known to be missing.
suggest_media_plugins() {
  have gst-inspect-1.0 || return 0
  if gst-inspect-1.0 matroskademux >/dev/null 2>&1 && gst-inspect-1.0 avdec_h264 >/dev/null 2>&1; then
    return 0
  fi
  if have pacman; then packages="gst-plugins-good gst-libav"
  elif have apt-get; then packages="gstreamer1.0-plugins-good gstreamer1.0-libav"
  elif have dnf; then packages="gstreamer1-plugins-good gstreamer1-plugin-libav"
  elif have zypper; then packages="gstreamer-plugins-good gstreamer-plugins-libav"
  else return 0
  fi
  echo "For video and audio in Stella, install: $packages"
}

install_linux() {
  arch="$(uname -m)"
  case "$arch" in
    x86_64 | amd64) url="$LINUX_X64"; name="stella-launcher-linux-x64" ;;
    aarch64 | arm64) url="$LINUX_ARM64"; name="stella-launcher-linux-arm64" ;;
    *)
      die "Stella for Linux is published for x86_64 and arm64 only (this machine is $arch). Visit ${SITE_ORIGIN} for details."
      ;;
  esac

  data_home="\${XDG_DATA_HOME:-$HOME/.local/share}"
  bin_dir="$data_home/stella/bin"
  target="$bin_dir/stella-launcher"
  if ! mkdir -p "$bin_dir"; then
    die "could not create $bin_dir."
  fi

  make_tmpdir
  # Staged next to the target so the final rename is atomic and safe even
  # while an older launcher is running.
  staged="$bin_dir/.stella-launcher.download"
  echo "Downloading the Stella launcher for Linux ($arch)..."
  download "$url" "$staged"
  verify "$staged" "$name"
  chmod +x "$staged"
  if ! mv -f "$staged" "$target"; then
    die "could not write $target."
  fi
  staged=""

  echo "Installed the Stella launcher to $target"
  ensure_linux_libraries
  ensure_engine_libraries
  note_guide "$data_home/stella"
  echo "Starting Stella. It finishes installing and adds Stella to your application menu."
  nohup "$target" </dev/null >/dev/null 2>&1 &
}

if ! have curl; then
  die "curl is required to install Stella."
fi

os="$(uname -s)"
case "$os" in
  Darwin) install_macos ;;
  Linux) install_linux ;;
  *) die "unsupported operating system: $os. Visit ${SITE_ORIGIN} to download." ;;
esac
`;
