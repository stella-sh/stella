#!/usr/bin/env bash
# Stasel's upstream libwebrtc XCFramework, pinned to the URL and SHA-256 of
# https://github.com/stasel/WebRTC/blob/159.0.0/Package.swift. Use only the iOS
# slice for this target, keep its privacy manifest, and don't ship headers.
set -euo pipefail
sdk="$1"; app="$2"
sha=34c3be7fbb40818e1f56215d58998811771692c8324d4583a1237ecc6fbaffa7
cache="${XDG_CACHE_HOME:-$HOME/.cache}/stella-webrtc"
mkdir -p "$cache" "$app/Frameworks"
zip="$cache/$sha.zip"
check() { echo "$sha  $1" | shasum -a 256 -c - >/dev/null; }
if [[ ! -f "$zip" ]] || ! check "$zip"; then
  download="$(mktemp "$cache/download.XXXXXX")"
  trap 'rm -f "$download"' EXIT
  curl -fsSL --retry 3 https://github.com/stasel/WebRTC/releases/download/159.0.0/WebRTC-M159.xcframework.zip -o "$download"
  check "$download"
  mv "$download" "$zip"
fi
slice=ios-arm64
[[ $sdk == iphonesimulator ]] && slice=ios-x86_64_arm64-simulator
stage="$(dirname "$app")/webrtc"
rm -rf "$stage"
unzip -q "$zip" "WebRTC.xcframework/$slice/*" WebRTC.xcframework/LICENSE -d "$stage"
framework="$app/Frameworks/WebRTC.framework"
cp -R "$stage/WebRTC.xcframework/$slice/WebRTC.framework" "$framework"
cp "$stage/WebRTC.xcframework/LICENSE" "$app/WebRTC-LICENSE.txt"
rm -rf "$framework/Headers" "$framework/Modules"
codesign --force --sign - --timestamp=none "$framework" >/dev/null