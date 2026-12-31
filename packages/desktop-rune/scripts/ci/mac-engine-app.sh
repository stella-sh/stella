#!/usr/bin/env bash
# Wraps stella-engine binaries in Stella.app (Contents/MacOS/stella-engine) and zips each as stella-engine-<platform>.zip,
# signed like the Electron identity (Developer ID, no hardened runtime, allow-jit for Hermes), so privacy grants already
# given to Stella carry over (DISTRIBUTION.md). Publish Rune Engine signs with it, and Build Rune Engine signs master's
# darwin builds with it ahead of time, so a publish of an already built engine needs no macOS runner.
#   mac-engine-app.sh <engine version> <out dir> <platform>=<stella-engine binary>...
# With APPLE_CERTIFICATE (base64 .p12), APPLE_CERTIFICATE_PASSWORD and APPLE_SIGNING_IDENTITY it signs with Developer ID
# in a temporary keychain and checks the designated requirement (team APPLE_TEAM); without them, ad-hoc. On our own Mac
# (scripts/local-build/build-engines-mac.sh) APPLE_SIGNING_HASH and APPLE_SIGNING_KEYCHAIN name an identity already in a
# keychain, and no keychain is made or added to the search list.
set -euo pipefail
version="$1" out="$2"; shift 2
repo="$(cd "$(dirname "$0")/../../../.." && pwd)"
build="$repo/packages/desktop/build"
team="${APPLE_TEAM:-7UVYHQ763X}"
identity="${APPLE_SIGNING_HASH:--}"
keychain_path="${APPLE_SIGNING_KEYCHAIN:-}"
if [[ -n "${APPLE_CERTIFICATE:-}" ]]; then
  temp="${RUNNER_TEMP:-$(mktemp -d)}"
  cert_path="$temp/stella-certificate.p12"
  keychain_path="$temp/stella-signing.keychain-db"
  keychain_password="$(openssl rand -base64 32)"
  printf '%s' "$APPLE_CERTIFICATE" | base64 --decode -o "$cert_path"
  security create-keychain -p "$keychain_password" "$keychain_path"
  trap 'security delete-keychain "$keychain_path" 2>/dev/null || true; rm -f "$cert_path"' EXIT
  security set-keychain-settings -lut 21600 "$keychain_path"
  security unlock-keychain -p "$keychain_password" "$keychain_path"
  security import "$cert_path" -P "$APPLE_CERTIFICATE_PASSWORD" -A -t cert -f pkcs12 -k "$keychain_path"
  security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$keychain_path"
  security list-keychains -d user -s "$keychain_path" login.keychain-db
  rm -f "$cert_path"
  identity="$APPLE_SIGNING_IDENTITY"
  [[ "$identity" == "Developer ID Application:"* ]] || identity="Developer ID Application: $identity"
fi
requirement="anchor apple generic and identifier \"com.stella.app\" and certificate leaf[subject.OU] = \"$team\""
mkdir -p "$out"
out="$(cd "$out" && pwd)"
for pair in "$@"; do
  platform="${pair%%=*}" binary="${pair#*=}"
  work="${RUNNER_TEMP:-/tmp}/mac-engine-app-$platform"
  app="$work/Stella.app"
  rm -rf "$work" && mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
  cp "$binary" "$app/Contents/MacOS/stella-engine"
  chmod 755 "$app/Contents/MacOS/stella-engine"
  cp "$build/icon.icns" "$app/Contents/Resources/Stella.icns"
  # The WebGL worker loads only the pinned ANGLE pair from the signed app.
  # Keep its revision in engine/ so a pin change invalidates stored app builds.
  libs="$app/Contents/Frameworks"
  node "$repo/packages/desktop-rune/engine/webgl/angle/fetch.mjs" "$libs" "$platform"
  mv "$libs/LICENSES.chromium.html.gz" "$app/Contents/Resources/"
  # Keep the worker's sibling angle/ lookup identical to local builds. ditto
  # preserves this in-bundle link while codesign seals the actual Frameworks.
  ln -s ../Frameworks "$app/Contents/MacOS/angle"
  cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>com.stella.app</string>
  <key>CFBundleExecutable</key><string>stella-engine</string>
  <key>CFBundleName</key><string>Stella</string>
  <key>CFBundleDisplayName</key><string>Stella</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>Stella</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>12.3</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Stella uses your microphone for voice conversations and screen recordings.</string>
</dict>
</plist>
PLIST
  plutil -lint "$app/Contents/Info.plist"
  # Sign inside-out. The engine's Hermes entitlement does not belong on EGL/GLES.
  sign=(--force --sign "$identity")
  if [[ "$identity" != "-" ]]; then sign+=(--timestamp --keychain "$keychain_path"); fi
  for dylib in "$libs/libEGL.dylib" "$libs/libGLESv2.dylib"; do
    codesign "${sign[@]}" "$dylib"
  done
  codesign "${sign[@]}" --entitlements "$build/engine.entitlements.plist" "$app"
  codesign --verify --deep --strict --verbose=2 "$app"
  if [[ "$identity" != "-" ]]; then codesign --verify -R="$requirement" "$app"; fi
  # Extended attributes add AppleDouble ._ entries on local Macs. They are not part of the signed app
  # and prevent the release publisher from building an engine delta. Keep the bundle and its symlink.
  (cd "$work" && ditto -c -k --norsrc --noextattr --keepParent Stella.app "$out/stella-engine-$platform.zip")
done
ls -la "$out"