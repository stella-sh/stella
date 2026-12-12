#!/usr/bin/env bash
# Builds Stella Rune for iOS: the engine static library (Rust), the JS bundle (Bun) and the
# Swift app, assembled into StellaRune.app (simulator by default).
#   scripts/build-ios.sh [--device] [--debug] [--skip-engine] [--skip-js] [--install <udid>] [--launch]
# A simulator build is com.stella.rune.dev in a SIMULATOR.<bundle id> Keychain group unless
# STELLA_IOS_BUNDLE_ID / STELLA_IOS_APP_ID_PREFIX say otherwise: com.stella.mobile with prefix
# 7UVYHQ763X installs over the React Native app's dev build with its Keychain items, to try the
# import of its data (ios/StellaRune/LegacyMigration.swift).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$here/../.." && pwd)"
export PATH="$HOME/.cargo/bin:$HOME/.bun/bin:/opt/homebrew/bin:$PATH"
sdk=iphonesimulator; rust_target=aarch64-apple-ios-sim; swift_target=arm64-apple-ios17.0-simulator
profile=release; skip_engine=0; skip_js=0; install=""; launch=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --device) sdk=iphoneos; rust_target=aarch64-apple-ios; swift_target=arm64-apple-ios17.0 ;;
    --dist) profile=dist ;;
    --skip-engine) skip_engine=1 ;;
    --skip-js) skip_js=1 ;;
    --install) install="$2"; shift ;;
    --launch) launch=1 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
target_dir="${STELLA_MOBILE_TARGET_DIR:-$HOME/projects/.rune-target-mobile}"
out="$here/build/$sdk"
app="$out/StellaRune.app"
mkdir -p "$out"

if [[ $skip_engine == 0 ]]; then
  # Native HTML pages run their scripts in Hermes, linked from static libraries built per target (the first time
  # only: a later run finds them in ~/.cache/stella-hermes and returns at once). The engine's IPHONEOS_DEPLOYMENT_TARGET
  # must be at least the Hermes pin's (16.0, jsvm/hermes/pin.json).
  bun "$repo/packages/desktop-rune/engine/jsvm/hermes/build-hermes.ts" --target "$rust_target" >/dev/null
  # Cargo never removes what older builds left in the target dir (each Rune pin left ~2 GB of crates and a 1.2 GB
  # engine archive; it reached 38 GB): scripts/prune-target.ts drops what this build's messages don't name.
  (cd "$here/engine" && IPHONEOS_DEPLOYMENT_TARGET=17.0 CARGO_TARGET_DIR="$target_dir" cargo build --profile "$profile" --target "$rust_target" \
    --message-format=json-render-diagnostics >"$out/engine-build.jsonl")
  bun "$here/scripts/prune-target.ts" "$target_dir" "$rust_target" "$profile" "$out/engine-build.jsonl" || true
fi
lib="$target_dir/$rust_target/$profile/libstella_mobile_engine.a"

if [[ $skip_js == 0 ]]; then
  # Dev builds talk to the dev backend; --dist builds to prod (STELLA_MOBILE_BACKEND overrides).
  backend="${STELLA_MOBILE_BACKEND:-$([[ $profile == dist ]] && echo prod || echo dev)}"
  bun "$here/js/build.ts" --out "$out/js" --backend "$backend" ${STELLA_JS_NO_MINIFY:+--no-minify}
  # Which backend the bundle talks to, so a later --skip-js build can tell what it reuses.
  echo "$backend" > "$out/js.backend"
fi

rm -rf "$app"
mkdir -p "$app/fonts"
sdk_path="$(xcrun --sdk "$sdk" --show-sdk-path)"
# STELLA_SWIFT_DEV=1 keeps the debug driver in a --dist build (a release build checked on a real phone).
swift_defines=(); [[ $profile == dist && -z "${STELLA_SWIFT_DEV:-}" ]] || swift_defines=(-D STELLA_DEV)
# libresolv: the system's DNS servers, which the direct device link (Iroh, in stella-p2p) reads.
# Push (aps-environment) and Sign in with Apple are entitlements. The simulator reads them from
# the binary's __entitlements section, as Xcode builds it (an ad-hoc signature that carries them
# is refused at launch); a device build signs them in with a real identity.
entitlements="$here/ios/StellaRune/StellaRune.entitlements"
link_entitlements=()
bundle_id="${STELLA_IOS_BUNDLE_ID:-$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$here/ios/StellaRune/Info.plist")}"
# The App Group the app shares with its extensions (ios/StellaRune/AppGroup.swift): group.<app bundle
# id> here; a store build takes its profile's (scripts/package-ios.sh).
app_group="group.$bundle_id"
# A simulator binary carries its entitlements in the executable: the App Group there is this build's.
sim_group() {
  /usr/libexec/PlistBuddy -c "Print :com.apple.security.application-groups" "$1" >/dev/null 2>&1 || return 0
  /usr/libexec/PlistBuddy -c "Delete :com.apple.security.application-groups" \
    -c "Add :com.apple.security.application-groups array" \
    -c "Add :com.apple.security.application-groups:0 string $app_group" "$1"
}
if [[ $sdk == iphonesimulator ]]; then
  # The Keychain (Keychain.swift) refuses an app without an application identifier and keychain
  # group (errSecMissingEntitlement); Xcode gives a simulator build simulated ones, as here. A device
  # build gets them from its provisioning profile (package-ios.sh).
  app_id_prefix="${STELLA_IOS_APP_ID_PREFIX:-SIMULATOR}"
  sim_entitlements="$out/StellaRune.sim.entitlements"
  cp "$entitlements" "$sim_entitlements"
  /usr/libexec/PlistBuddy -c "Add :application-identifier string $app_id_prefix.$bundle_id" "$sim_entitlements"
  /usr/libexec/PlistBuddy -c "Add :keychain-access-groups array" -c "Add :keychain-access-groups:0 string $app_id_prefix.$bundle_id" "$sim_entitlements"
  sim_group "$sim_entitlements"
  link_entitlements=(-Xlinker -sectcreate -Xlinker __TEXT -Xlinker __entitlements -Xlinker "$sim_entitlements")
fi
bash "$here/ios/webrtc.sh" "$sdk" "$app"
rtc="$out/webrtc/WebRTC.xcframework"
if [[ $sdk == iphoneos ]]; then rtc="$rtc/ios-arm64"; else rtc="$rtc/ios-x86_64_arm64-simulator"; fi
# The few Objective-C and C helpers Swift can't do itself (Bridging.h), compiled beside it.
objc_objs=()
for m in "$here"/ios/StellaRune/*.m "$here"/ios/StellaRune/*.c; do
  o="$out/$(basename "${m%.*}").o"
  arc=(); [[ $m == *.m ]] && arc=(-fobjc-arc)
  xcrun --sdk "$sdk" clang -O2 ${arc[@]+"${arc[@]}"} -target "$swift_target" -isysroot "$sdk_path" -c "$m" -o "$o"
  objc_objs+=("$o")
done
xcrun --sdk "$sdk" swiftc -O ${swift_defines[@]+"${swift_defines[@]}"} -target "$swift_target" -sdk "$sdk_path" \
  -F "$rtc" -framework WebRTC -framework CallKit -framework PushKit -Xlinker -rpath -Xlinker @executable_path/Frameworks \
  -import-objc-header "$here/ios/StellaRune/Bridging.h" \
  "$here"/ios/StellaRune/*.swift "$here"/ios/Shared/*.swift \
  "${objc_objs[@]}" \
  "$lib" \
  -Xlinker -dead_strip ${link_entitlements[@]+"${link_entitlements[@]}"} \
  -framework UIKit -framework Metal -framework QuartzCore -framework JavaScriptCore -framework CoreText \
  -framework CoreGraphics -framework CoreVideo -framework CoreMedia -framework AVFoundation -framework IOSurface \
  -framework Security -framework SafariServices -framework PhotosUI -framework Photos -framework UniformTypeIdentifiers -framework UserNotifications -framework Network -framework AudioToolbox -framework AuthenticationServices -framework StoreKit -framework QuickLookThumbnailing -framework MetricKit -framework CarPlay \
  -framework CoreFoundation -framework Foundation -framework SystemConfiguration -lc++ -liconv -lresolv \
  -o "$app/StellaRune"
cp "$here/ios/StellaRune/Info.plist" "$app/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier $bundle_id" "$app/Info.plist"
cp "$here/ios/StellaRune/PrivacyInfo.xcprivacy" "$app/PrivacyInfo.xcprivacy"
if [[ $sdk == iphoneos ]]; then
  /usr/libexec/PlistBuddy -c "Set :CFBundleSupportedPlatforms:0 iPhoneOS" "$app/Info.plist"
fi
for loc in "$here"/ios/StellaRune/*.lproj; do
  [[ -d "$loc" ]] && cp -R "$loc" "$app/"
done
cp "$out/js/app.js" "$app/app.js"
# This binary's native ABI, the baked bundle's version and its OTA channel (scripts/ota.ts, ios/StellaRune/Ota.swift).
bun "$here/scripts/ota.ts" base ios --js "$out/js" --backend "$(cat "$out/js.backend" 2>/dev/null || echo none)" > "$app/ota-base.json"
cp "$repo"/packages/desktop-rune/ui/theme/fonts/*.ttf "$app/fonts/"
[[ -d "$out/js/assets" ]] && cp -R "$out/js/assets" "$app/assets"
/usr/libexec/PlistBuddy -c "Add :StellaAppGroup string $app_group" "$app/Info.plist"

# App extensions: each ios/Extensions/<Name>/ is PlugIns/<Name>.appex, from its Swift sources, its
# Info.plist (NSExtension), <Name>.entitlements and extension.conf: `suffix` (its bundle id after
# the app's: <app id>.<suffix>), `entry` (nsextension: NSExtensionMain runs the principal class;
# main: the sources' own @main is the entry; a WidgetKit widget keeps its @main but takes
# nsextension, as Xcode links it, or it exits as soon as it starts) and `frameworks`. ios/Shared/*.swift
# is compiled into the app and every extension, so it must be extension-safe (no UIApplication.shared).
for ext_dir in "$here"/ios/Extensions/*/; do
  [[ -f "$ext_dir/extension.conf" ]] || continue
  name="$(basename "$ext_dir")"; suffix=""; entry=nsextension; frameworks=()
  # shellcheck disable=SC1091
  source "$ext_dir/extension.conf"
  appex="$app/PlugIns/$name.appex"
  rm -rf "$appex"; mkdir -p "$appex"
  ext_id="$bundle_id.$suffix"
  ext_link=()
  if [[ $sdk == iphonesimulator ]]; then
    ext_ents="$out/$name.sim.entitlements"
    cp "$ext_dir/$name.entitlements" "$ext_ents"
    /usr/libexec/PlistBuddy -c "Add :application-identifier string $app_id_prefix.$ext_id" "$ext_ents"
    sim_group "$ext_ents"
    ext_link=(-Xlinker -sectcreate -Xlinker __TEXT -Xlinker __entitlements -Xlinker "$ext_ents")
  fi
  entry_flags=()
  [[ $entry == nsextension ]] && entry_flags=(-Xlinker -e -Xlinker _NSExtensionMain)
  fw_flags=()
  for fw in ${frameworks[@]+"${frameworks[@]}"}; do fw_flags+=(-framework "$fw"); done
  xcrun --sdk "$sdk" swiftc -O ${swift_defines[@]+"${swift_defines[@]}"} -target "$swift_target" -sdk "$sdk_path" \
    -application-extension -parse-as-library -module-name "$name" \
    "$ext_dir"/*.swift "$here"/ios/Shared/*.swift ${entry_flags[@]+"${entry_flags[@]}"} ${ext_link[@]+"${ext_link[@]}"} \
    -framework Foundation ${fw_flags[@]+"${fw_flags[@]}"} -Xlinker -dead_strip \
    -o "$appex/$name"
  cp "$ext_dir/Info.plist" "$appex/Info.plist"
  # Each executable has its own privacy manifest (its required-reason APIs).
  cp "$ext_dir/PrivacyInfo.xcprivacy" "$appex/PrivacyInfo.xcprivacy"
  for kv in "CFBundleIdentifier $ext_id" "CFBundleExecutable $name" \
    "CFBundleShortVersionString $(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$app/Info.plist")" \
    "CFBundleVersion $(/usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "$app/Info.plist")" "StellaAppGroup $app_group"; do
    /usr/libexec/PlistBuddy -c "Delete :${kv%% *}" "$appex/Info.plist" >/dev/null 2>&1 || true
    /usr/libexec/PlistBuddy -c "Add :${kv%% *} string ${kv#* }" "$appex/Info.plist"
  done
  /usr/libexec/PlistBuddy -c "Delete :CFBundleSupportedPlatforms" "$appex/Info.plist" >/dev/null 2>&1 || true
  /usr/libexec/PlistBuddy -c "Add :CFBundleSupportedPlatforms array" \
    -c "Add :CFBundleSupportedPlatforms:0 string $([[ $sdk == iphoneos ]] && echo iPhoneOS || echo iPhoneSimulator)" "$appex/Info.plist"
  codesign --force --sign - --timestamp=none "$appex" >/dev/null
done

codesign --force --sign - --timestamp=none "$app" >/dev/null
echo "built $app ($(du -sh "$app" | cut -f1); binary $(du -h "$app/StellaRune" | cut -f1); js $(du -h "$app/app.js" | cut -f1); ota $(cat "$app/ota-base.json"))"

if [[ -n "$install" ]]; then
  xcrun simctl install "$install" "$app"
  if [[ $launch == 1 ]]; then
    xcrun simctl terminate "$install" "$bundle_id" >/dev/null 2>&1 || true
    xcrun simctl launch "$install" "$bundle_id"
  fi
fi
