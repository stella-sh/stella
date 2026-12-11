#!/bin/bash
# Builds build/Stella.app: the Rust supervisor (launcher/supervisor) for Apple silicon and Intel, joined into
# one universal StellaLauncher, with the release settings in Info.plist, the window's fonts and the icon.
# The settings come from the environment as before (STELLA_LAUNCHER_VERSION, STELLA_LAUNCHER_PUBLISHED,
# STELLA_BACKEND_URL, STELLA_RELEASES_URL, STELLA_LAUNCHER_RELEASE_PUBLIC_KEY, STELLA_APP_RELEASE_PUBLIC_KEY,
# STELLA_APPLE_TEAM_ID); the supervisor's build also bakes them in, and Info.plist wins when both are there.
set -euo pipefail
cd "$(dirname "$0")"

manifest="../supervisor/Cargo.toml"
targets=(aarch64-apple-darwin x86_64-apple-darwin)
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-12.0}"

if [ -n "${STELLA_APP_RELEASE_PUBLIC_KEY:-}" ]; then
  app_key_id="${STELLA_APP_RELEASE_PUBLIC_KEY%%:*}" app_key="${STELLA_APP_RELEASE_PUBLIC_KEY#*:}"
  if [ "$app_key_id" = "$STELLA_APP_RELEASE_PUBLIC_KEY" ] || [ "${#app_key_id}" -lt 1 ] || [ "${#app_key_id}" -gt 95 ] ||
    ! [[ "$app_key_id" =~ ^[A-Za-z0-9._-]+$ ]] || [ "${#app_key}" -ne 2648 ] || ! [[ "$app_key" =~ ^[A-Za-z0-9+/]+==$ ]]; then
    echo "STELLA_APP_RELEASE_PUBLIC_KEY must be <keyId>:<base64 of a 1984-byte ed25519+mldsa65 public key>" >&2
    exit 1
  fi
fi

if command -v rustup >/dev/null 2>&1; then
  installed="$(rustup target list --installed)"
  for t in "${targets[@]}"; do
    grep -qx "$t" <<<"$installed" || rustup target add "$t"
  done
fi

target_dir="$(cargo metadata --format-version 1 --no-deps --manifest-path "$manifest" |
  /usr/bin/python3 -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])')"
slices=()
for t in "${targets[@]}"; do
  cargo build --release --manifest-path "$manifest" --target "$t"
  slices+=("$target_dir/$t/release/stella-launcher")
done

app="build/Stella.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
lipo -create "${slices[@]}" -output "$app/Contents/MacOS/StellaLauncher"
chmod 755 "$app/Contents/MacOS/StellaLauncher"
cp Resources/Info.plist "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${STELLA_LAUNCHER_VERSION:-0}" "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :StellaLauncherPublished string ${STELLA_LAUNCHER_PUBLISHED:-0}" "$app/Contents/Info.plist"
if [ -n "${STELLA_BACKEND_URL:-}" ]; then
  /usr/libexec/PlistBuddy -c "Add :StellaBackendURL string $STELLA_BACKEND_URL" "$app/Contents/Info.plist"
fi
if [ -n "${STELLA_RELEASES_URL:-}" ]; then
  /usr/libexec/PlistBuddy -c "Add :StellaReleasesURL string ${STELLA_RELEASES_URL%/}" "$app/Contents/Info.plist"
fi
if [ -n "${STELLA_LAUNCHER_RELEASE_PUBLIC_KEY:-}" ]; then
  /usr/libexec/PlistBuddy -c "Add :StellaLauncherReleasePublicKey string $STELLA_LAUNCHER_RELEASE_PUBLIC_KEY" "$app/Contents/Info.plist"
fi
if [ -n "${STELLA_APP_RELEASE_PUBLIC_KEY:-}" ]; then
  /usr/libexec/PlistBuddy -c "Add :StellaAppReleasePublicKey string $STELLA_APP_RELEASE_PUBLIC_KEY" "$app/Contents/Info.plist"
fi
if [ -n "${STELLA_APPLE_TEAM_ID:-}" ]; then
  /usr/libexec/PlistBuddy -c "Add :StellaAppleTeamID string $STELLA_APPLE_TEAM_ID" "$app/Contents/Info.plist"
fi
cp ../common/fonts/*.ttf "$app/Contents/Resources/"
icon="../../packages/desktop/build/icon.icns"
[ -f "$icon" ] || icon="Resources/icon.icns"
if [ -f "$icon" ]; then cp "$icon" "$app/Contents/Resources/Stella.icns"; fi

codesign --force --sign - --identifier com.stella.launcher "$app"
codesign --verify --strict --verbose=1 "$app"
lipo -info "$app/Contents/MacOS/StellaLauncher"
reported="$("$app/Contents/MacOS/StellaLauncher" --version)"
if [ "$reported" != "${STELLA_LAUNCHER_VERSION:-0}" ]; then
  echo "Stella.app reports version '$reported', expected ${STELLA_LAUNCHER_VERSION:-0}" >&2
  exit 1
fi
echo "Built $(pwd)/$app (version ${STELLA_LAUNCHER_VERSION:-0})"