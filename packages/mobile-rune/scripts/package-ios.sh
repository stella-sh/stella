#!/usr/bin/env bash
# Packages Stella Rune for the App Store / TestFlight: a prod (--dist) device build, its app icon
# compiled into an asset catalog, the Info.plist an App Store upload needs, signed with an
# App Store provisioning profile and zipped into an .ipa. Optionally uploads it.
#   scripts/package-ios.sh --profile <file.mobileprovision> [--identity <name|sha1>] [--keychain <path>]
#                          [--p12 <file> --p12-password-file <file>]
#                          [--ext-profile <suffix>=<file.mobileprovision>]...
#                          [--store [--allow-missing <entitlement>]...]
#                          [--bundle-id com.stella.rune] [--version 0.1.0] [--build <n>]
#                          [--skip-engine] [--skip-js] [--upload --api-key <id> --api-issuer <id> --p8 <file>]
# --p12 signs with rcodesign (apple-codesign) from that certificate instead of codesign and a
# Keychain identity. Each app extension in ios/Extensions/<Name> is signed with the profile given
# for its bundle id suffix (extension.conf `suffix`, e.g. --ext-profile share-extension=x.mobileprovision);
# one with no profile is left out of the build, with a note.
# --store (the App Store build that replaces the React Native app) refuses to package what would
# quietly lose a feature: an extension with no profile, an entitlement a bundle asks for that its
# profile doesn't grant (unless named with --allow-missing), a bundle without its privacy
# manifest, or an extension asking for an App Group other than the app's.
# The bundle id must match the profile's. Of ios/StellaRune/StellaRune.entitlements (push, Time
# Sensitive notifications, Sign in with Apple) the build signs in what the profile grants, with the
# profile's values, so enabling a capability on the App ID and making a new profile is all it takes
# to turn one on.
# --bundle-id com.stella.mobile ships it in place of the React Native app (the same Keychain group,
# team.bundle id): its first launch takes over that app's sessions, servers, device link and unsent
# messages (ios/StellaRune/LegacyMigration.swift). Under any other bundle id there is nothing to take.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
profile=""; identity="Apple Distribution"; keychain=""; p12=""; p12_pass=""; ext_profiles=(); bundle_id="com.stella.rune"
version="0.1.0"; build="$(date -u +%y%m%d%H%M)"; build_args=(); upload=0; api_key=""; api_issuer=""; p8=""
store=0; allow_missing=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) profile="$2"; shift ;;
    --identity) identity="$2"; shift ;;
    --keychain) keychain="$2"; shift ;;
    --p12) p12="$2"; shift ;;
    --p12-password-file) p12_pass="$2"; shift ;;
    --ext-profile) ext_profiles+=("$2"); shift ;;
    --bundle-id) bundle_id="$2"; shift ;;
    --version) version="$2"; shift ;;
    --build) build="$2"; shift ;;
    --skip-engine|--skip-js) build_args+=("$1") ;;
    --upload) upload=1 ;;
    --store) store=1 ;;
    --allow-missing) allow_missing+=("$2"); shift ;;
    --api-key) api_key="$2"; shift ;;
    --api-issuer) api_issuer="$2"; shift ;;
    --p8) p8="$2"; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
[[ -f "$profile" ]] || { echo "--profile <file.mobileprovision> is required" >&2; exit 2; }
if [[ $upload == 1 && ( -z "$api_key" || -z "$api_issuer" || ! -f "$p8" ) ]]; then
  echo "--upload needs --api-key, --api-issuer and --p8" >&2; exit 2
fi

# A store build never carries the debug driver: STELLA_SWIFT_DEV (left exported from checking a
# release build on a phone) would compile it in.
if [[ -n "${STELLA_SWIFT_DEV:-}" ]]; then
  echo "STELLA_SWIFT_DEV is set: unset it to package a store build" >&2; exit 2
fi
"$here/scripts/build-ios.sh" --device --dist ${build_args[@]+"${build_args[@]}"}
# --skip-js reuses build/iphoneos/js, which a plain device build fills with a dev-backend bundle.
if [[ "$(cat "$here/build/iphoneos/js.backend" 2>/dev/null)" != "${STELLA_MOBILE_BACKEND:-prod}" ]]; then
  echo "build/iphoneos/js isn't a ${STELLA_MOBILE_BACKEND:-prod} bundle: build without --skip-js" >&2; exit 2
fi
# A store build reads production OTAs only (ios/StellaRune/Ota.swift); its native ABI is what a JS-only OTA must be built for.
grep -q '"channel":"production"' "$here/build/iphoneos/StellaRune.app/ota-base.json" || { echo "ota-base.json isn't on the production channel" >&2; exit 2; }
echo "native ABI $(sed -n 's/.*"abi":"\([^"]*\)".*/\1/p' "$here/build/iphoneos/StellaRune.app/ota-base.json") (publish OTAs for this binary with --native-ref $(git -C "$here" rev-parse HEAD))"
if grep -aq DebugDriver "$here/build/iphoneos/StellaRune.app/StellaRune"; then
  echo "the binary has the debug driver in it: not a store build" >&2; exit 2
fi

out="$here/build/iphoneos"
app="$out/StellaRune.app"
work="$out/package"
rm -rf "$work"; mkdir -p "$work"
plist="$app/Info.plist"
pb() { /usr/libexec/PlistBuddy -c "$1" "$2"; }

security cms -D -i "$profile" > "$work/profile.plist"
profile_app_id="$(pb "Print :Entitlements:application-identifier" "$work/profile.plist")"
team="$(pb "Print :Entitlements:com.apple.developer.team-identifier" "$work/profile.plist")"
[[ "$profile_app_id" == "$team.$bundle_id" ]] || { echo "profile is for $profile_app_id, not $team.$bundle_id" >&2; exit 1; }

# App icon: one 1024 px image; actool renders every size and writes CFBundleIcons.
catalog="$work/Assets.xcassets"
mkdir -p "$catalog/AppIcon.appiconset"
cp "$here/ios/StellaRune/AppIcon.png" "$catalog/AppIcon.appiconset/AppIcon.png"
printf '{"info":{"author":"xcode","version":1}}\n' > "$catalog/Contents.json"
printf '{"images":[{"filename":"AppIcon.png","idiom":"universal","platform":"ios","size":"1024x1024"}],"info":{"author":"xcode","version":1}}\n' \
  > "$catalog/AppIcon.appiconset/Contents.json"
xcrun actool "$catalog" --compile "$app" --platform iphoneos --minimum-deployment-target 17.0 \
  --target-device iphone --target-device ipad --app-icon AppIcon \
  --output-partial-info-plist "$work/icons.plist" --output-format human-readable-text >/dev/null

xcode_version="$(xcodebuild -version | awk 'NR==1 {print $2}')"
IFS=. read -r xc_major xc_minor xc_patch <<< "$xcode_version"
sdk_version="$(xcrun --sdk iphoneos --show-sdk-version)"
sdk_build="$(xcrun --sdk iphoneos --show-sdk-build-version)"
set_key() { pb "Delete :$1" "$plist" >/dev/null 2>&1 || true; pb "Add :$1 $2 $3" "$plist"; }
set_key CFBundleIdentifier string "$bundle_id"
set_key CFBundleShortVersionString string "$version"
set_key CFBundleVersion string "$build"
# Shipped in place of the React Native app it takes that app's name on the Home Screen, and
# answers its stella-mobile:// links (sign-in and pairing links made for it) as well.
if [[ "$bundle_id" == com.stella.mobile ]]; then
  set_key CFBundleDisplayName string Stella
  set_key CFBundleName string Stella
  pb "Print :CFBundleURLTypes:0:CFBundleURLSchemes" "$plist" | grep -qx '    stella-mobile' ||
    pb "Add :CFBundleURLTypes:0:CFBundleURLSchemes: string stella-mobile" "$plist"
fi
set_key UIRequiresFullScreen bool true
set_key DTPlatformName string iphoneos
set_key DTPlatformVersion string "$sdk_version"
set_key DTPlatformBuild string "$sdk_build"
set_key DTSDKName string "iphoneos$sdk_version"
set_key DTSDKBuild string "$sdk_build"
set_key DTXcode string "$(printf '%d%d%d' "$xc_major" "${xc_minor:-0}" "${xc_patch:-0}")"
set_key DTXcodeBuild string "$(xcodebuild -version | awk 'NR==2 {print $3}')"
set_key DTCompiler string com.apple.compilers.llvm.clang.1_0
set_key BuildMachineOSBuild string "$(sw_vers -buildVersion)"
pb "Merge $work/icons.plist" "$plist"
plutil -convert binary1 "$plist"

# A bundle's entitlements: its profile's, keeping the identity ones and those the bundle asks for
# (its .entitlements file), with the profile's values.
top_keys() { plutil -p "$1" | sed -n 's/^  "\([^"]*\)" => .*/\1/p'; }
bundle_entitlements() { # <profile.plist> <wanted .entitlements> <bundle id> <out>
  local from="$1" want_file="$2" id="$3" ents="$4" wanted key
  /usr/libexec/PlistBuddy -x -c "Print :Entitlements" "$from" > "$ents"
  wanted="$(top_keys "$want_file")"
  for key in $(top_keys "$ents"); do
    case "$key" in
      application-identifier|com.apple.developer.team-identifier|get-task-allow|beta-reports-active|keychain-access-groups) ;;
      *) grep -qxF "$key" <<< "$wanted" || pb "Delete :$key" "$ents" ;;
    esac
  done
  local value granted
  for key in $wanted; do
    granted="$(pb "Print :$key" "$ents" 2>/dev/null)" || {
      if [[ $store == 1 ]] && ! printf '%s\n' ${allow_missing[@]+"${allow_missing[@]}"} | grep -qxF -- "$key"; then
        echo "--store: the $id profile doesn't grant $key (pass --allow-missing $key to ship without it)" >&2; exit 1
      fi
      echo "note: the $id profile doesn't grant $key; it goes without it" >&2; continue
    }
    # A profile lists the values a key may take where the signature holds one (App Attest's
    # environment: development and production): sign the one the bundle asks for.
    value="$(pb "Print :$key" "$want_file")"
    [[ "$granted" == "Array {"* && "$value" != *$'\n'* && "$value" != "Array {"* && "$value" != "Dict {"* ]] || continue
    sed 's/^ *//' <<< "$granted" | grep -qxF -- "$value" || continue
    pb "Delete :$key" "$ents"
    pb "Add :$key string $value" "$ents"
  done
  pb "Delete :keychain-access-groups" "$ents" >/dev/null 2>&1 || true
  pb "Add :keychain-access-groups array" "$ents"
  pb "Add :keychain-access-groups:0 string $team.$id" "$ents"
}
sign_bundle() { # <bundle> <entitlements>
  if [[ -n "$p12" ]]; then
    rcodesign sign --p12-file "$p12" --p12-password-file "$p12_pass" --entitlements-xml-path "$2" "$1" >/dev/null
  else
    local cmd=(codesign --force --sign "$identity" --entitlements "$2" --generate-entitlement-der)
    [[ -n "$keychain" ]] && cmd+=(--keychain "$keychain")
    "${cmd[@]}" "$1"
  fi
}

# Sign nested frameworks without app entitlements before signing the parent.
for framework in "$app"/Frameworks/*.framework; do
  [[ -d "$framework" ]] || continue
  if [[ -n "$p12" ]]; then
    rcodesign sign --p12-file "$p12" --p12-password-file "$p12_pass" "$framework" >/dev/null
  else
    cmd=(codesign --force --sign "$identity")
    [[ -n "$keychain" ]] && cmd+=(--keychain "$keychain")
    "${cmd[@]}" "$framework"
  fi
done

# Extensions first: a bundle's signature covers the bundles inside it.
ext_groups=()
for appex in "$app"/PlugIns/*.appex; do
  [[ -d "$appex" ]] || continue
  name="$(basename "$appex" .appex)"; suffix=""
  # shellcheck disable=SC1090
  source "$here/ios/Extensions/$name/extension.conf"
  ext_id="$bundle_id.$suffix"; ext_profile=""
  for pair in ${ext_profiles[@]+"${ext_profiles[@]}"}; do [[ "${pair%%=*}" == "$suffix" ]] && ext_profile="${pair#*=}"; done
  if [[ -z "$ext_profile" ]]; then
    [[ $store == 1 ]] && { echo "--store: no --ext-profile for $suffix ($name)" >&2; exit 1; }
    echo "note: no --ext-profile for $suffix; $name is left out of the build" >&2
    rm -rf "$appex"; continue
  fi
  security cms -D -i "$ext_profile" > "$work/$name.profile.plist"
  [[ "$(pb "Print :Entitlements:application-identifier" "$work/$name.profile.plist")" == "$team.$ext_id" ]] ||
    { echo "the $suffix profile isn't for $team.$ext_id" >&2; exit 1; }
  ext_plist="$appex/Info.plist"
  plutil -convert xml1 "$ext_plist"
  for kv in "CFBundleIdentifier string $ext_id" "CFBundleShortVersionString string $version" "CFBundleVersion string $build" \
    "DTPlatformName string iphoneos" "DTPlatformVersion string $sdk_version" "DTPlatformBuild string $sdk_build" \
    "DTSDKName string iphoneos$sdk_version" "DTSDKBuild string $sdk_build" "MinimumOSVersion string 17.0" \
    "DTXcode string $(pb "Print :DTXcode" "$plist")" "DTXcodeBuild string $(pb "Print :DTXcodeBuild" "$plist")" \
    "DTCompiler string com.apple.compilers.llvm.clang.1_0" "BuildMachineOSBuild string $(sw_vers -buildVersion)"; do
    set -- $kv; pb "Delete :$1" "$ext_plist" >/dev/null 2>&1 || true; pb "Add :$1 $2 $3" "$ext_plist"
  done
  pb "Delete :StellaAppGroup" "$ext_plist" >/dev/null 2>&1 || true
  ext_group="$(pb "Print :Entitlements:com.apple.security.application-groups:0" "$work/$name.profile.plist" 2>/dev/null || true)"
  [[ -n "$ext_group" ]] && pb "Add :StellaAppGroup string $ext_group" "$ext_plist"
  if [[ $store == 1 ]]; then
    [[ -f "$appex/PrivacyInfo.xcprivacy" ]] || { echo "--store: $name has no privacy manifest" >&2; exit 1; }
    if grep -q com.apple.security.application-groups "$here/ios/Extensions/$name/$name.entitlements"; then
      [[ -n "$ext_group" ]] || { echo "--store: the $suffix profile grants no App Group" >&2; exit 1; }
      ext_groups+=("$name=$ext_group")
    fi
  fi
  plutil -convert binary1 "$ext_plist"
  cp "$ext_profile" "$appex/embedded.mobileprovision"
  bundle_entitlements "$work/$name.profile.plist" "$here/ios/Extensions/$name/$name.entitlements" "$ext_id" "$work/$name.entitlements.plist"
  sign_bundle "$appex" "$work/$name.entitlements.plist"
  echo "signed $name ($ext_id)"
done
rmdir "$app/PlugIns" 2>/dev/null || true

cp "$profile" "$app/embedded.mobileprovision"
# The App Group the app and its extensions share (ios/StellaRune/AppGroup.swift), as the profile names it.
app_group="$(pb "Print :Entitlements:com.apple.security.application-groups:0" "$work/profile.plist" 2>/dev/null || true)"
plutil -convert xml1 "$plist"
pb "Delete :StellaAppGroup" "$plist" >/dev/null 2>&1 || true
[[ -n "$app_group" ]] && pb "Add :StellaAppGroup string $app_group" "$plist"
if [[ $store == 1 ]]; then
  [[ -n "$app_group" ]] || { echo "--store: the $bundle_id profile grants no App Group" >&2; exit 1; }
  [[ -f "$app/PrivacyInfo.xcprivacy" ]] || { echo "--store: the app has no privacy manifest" >&2; exit 1; }
  for pair in ${ext_groups[@]+"${ext_groups[@]}"}; do
    [[ "${pair#*=}" == "$app_group" ]] || { echo "--store: ${pair%%=*} shares ${pair#*=}, the app $app_group" >&2; exit 1; }
  done
  for ext_dir in "$here"/ios/Extensions/*/; do
    [[ -d "$app/PlugIns/$(basename "$ext_dir").appex" ]] || { echo "--store: $(basename "$ext_dir") isn't in the app" >&2; exit 1; }
  done
fi
plutil -convert binary1 "$plist"
entitlements="$work/entitlements.plist"
bundle_entitlements "$work/profile.plist" "$here/ios/StellaRune/StellaRune.entitlements" "$bundle_id" "$entitlements"
sign_bundle "$app" "$entitlements"
codesign --verify --deep --strict --verbose=1 "$app"

ipa="$out/StellaRune-$version-$build.ipa"
rm -rf "$work/Payload" "$ipa"
mkdir -p "$work/Payload"
cp -R "$app" "$work/Payload/"
(cd "$work" && ditto -c -k --sequesterRsrc --keepParent Payload "$ipa")
echo "packaged $ipa ($bundle_id $version ($build), $(du -h "$ipa" | cut -f1))"

if [[ $upload == 1 ]]; then
  xcrun altool --upload-app -f "$ipa" -t ios --api-key "$api_key" --api-issuer "$api_issuer" --p8-file-path "$p8"
fi
