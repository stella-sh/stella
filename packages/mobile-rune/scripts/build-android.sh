#!/usr/bin/env bash
# Builds Stella Rune for Android: the engine shared library (Rust, per ABI), the JS bundle (Bun)
# and the Kotlin app (Gradle).
#   scripts/build-android.sh [--abi x86_64|arm64-v8a|all] [--dist] [--skip-engine] [--skip-js]
#                            [--install] [--launch] [--probe] [--minify]
#   scripts/build-android.sh --release [--version-code N] [--version-name X.Y.Z]
# Without --release: a development APK (`com.stella.rune.dev`, debug, dev backend; --dist for the
# prod backend and the optimised engine). --install/--launch go to the one device adb sees (ANDROID_SERIAL picks one of
# several); --probe launches the first-light probe screen (STELLA_PHONE_UI=probe). --minify runs the
# development APK through R8 with the release's rules (app/proguard-rules.pro), to check what JNI,
# V8 or a WebView reaches by name with the debug driver and dev sign-in still there (not debuggable,
# so no run-as: drive it with `adb shell am start -d 'stella-rune://debug/<action>?…'`, read logcat).
#
# --release is the Play build: an Android App Bundle (AAB) as `com.fromyou.stella`, the listing the
# React Native app has, with both ABIs, the `dist` engine and a fresh prod JS bundle (no skips, no
# backend override), signed with the upload key, written to build/android/out/. It needs:
#   STELLA_UPLOAD_STORE_FILE      the upload keystore (outside the repo)
#   STELLA_UPLOAD_STORE_PASSWORD  its password
#   STELLA_UPLOAD_KEY_ALIAS       the key's alias in it
#   STELLA_UPLOAD_KEY_PASSWORD    the key's password, when it isn't the store's
# The version code defaults to the UTC time as yyDDDHHmm (year, day of the year, hour, minute):
# always above the listing's last code (30, the React Native app's) and above every earlier
# build, within Play's 2100000000 limit until 2099. Play keeps every code it has seen: once a
# Rune build is uploaded, any later build of the old app needs a higher code too.
# It then checks the bundle: package, version code, signer, and 16 KB page alignment of every
# native library in the APKs Play would make from it. The build is shrunk and obfuscated by R8: the
# mapping (to retrace stack traces) is inside the bundle for Play and copied beside it.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$here/../.." && pwd)"
source "$here/scripts/android-env.sh"
unset RUSTUP_TOOLCHAIN
abis=(x86_64 arm64-v8a); profile=release; skip_engine=0; skip_js=0; install=0; launch=0; ui=""
release=0; version_code=""; version_name="1.1.0"; minify=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --abi) [[ "$2" == all ]] && abis=(x86_64 arm64-v8a) || abis=("$2"); shift ;;
    --dist) profile=dist ;;
    --skip-engine) skip_engine=1 ;;
    --skip-js) skip_js=1 ;;
    --install) install=1 ;;
    --launch) install=1; launch=1 ;;
    --probe) ui=probe ;;
    --minify) minify=1 ;;
    --release) release=1 ;;
    --version-code) version_code="$2"; shift ;;
    --version-name) version_name="$2"; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
if [[ $release == 1 ]]; then
  if [[ $skip_engine == 1 || $skip_js == 1 || $install == 1 || $minify == 1 || ${#abis[@]} != 2 ]]; then
    echo "--release builds everything for every ABI: drop --skip-engine, --skip-js, --abi, --install and --minify" >&2; exit 2
  fi
  if [[ -n "${STELLA_MOBILE_BACKEND:-}" ]]; then
    echo "--release always uses the prod backend: unset STELLA_MOBILE_BACKEND" >&2; exit 2
  fi
  for v in STELLA_UPLOAD_STORE_FILE STELLA_UPLOAD_STORE_PASSWORD STELLA_UPLOAD_KEY_ALIAS; do
    [[ -n "${!v:-}" ]] || { echo "--release needs $v (the upload key, kept outside the repo)" >&2; exit 2; }
  done
  [[ -f "$STELLA_UPLOAD_STORE_FILE" ]] || { echo "no upload keystore at $STELLA_UPLOAD_STORE_FILE" >&2; exit 2; }
  version_code="${version_code:-$(date -u +%y%j%H%M | sed 's/^0*//')}"
  if ! [[ "$version_code" =~ ^[0-9]+$ ]] || (( version_code <= 30 || version_code > 2100000000 )); then
    echo "version code $version_code must be above 30 (the listing's last) and at most 2100000000" >&2; exit 2
  fi
  export STELLA_VERSION_CODE="$version_code" STELLA_VERSION_NAME="$version_name"
  profile=dist
fi
target_dir="${STELLA_MOBILE_TARGET_DIR:-$HOME/Projects/.rune-target-android}"
out="$here/build/android"
# Only this build's ABIs and profile go in: a release build's libraries never ride along in a dev one.
rm -rf "$out/jniLibs"
mkdir -p "$out/jniLibs" "$out/assets"
strip="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"

for abi in "${abis[@]}"; do
  case "$abi" in
    x86_64) t=x86_64-linux-android ;;
    arm64-v8a) t=aarch64-linux-android ;;
    *) echo "unknown ABI $abi" >&2; exit 2 ;;
  esac
  if [[ $skip_engine == 0 ]]; then
    # Rust's Android targets ship std built for API 21: no ELF TLS, so every `thread_local!`
    # (std's, the engine's and its crates', 150+) takes its own pthread key, and bionic has 128 for
    # the whole process. The WebView (Chromium), V8 and ART take theirs too, and the next Rust
    # thread-local touched after they ran out aborted the app ("out of TLS keys"). The app needs
    # API 30 (bionic has ELF TLS from 29), so std is built here with native ELF TLS (none of those
    # keys): RUSTC_BOOTSTRAP for -Z on the pinned stable toolchain, which needs its rust-src.
    # Native HTML pages run their scripts in Hermes, linked from static libraries built per target (the first time
    # only: a later run finds them in ~/.cache/stella-hermes), as build-ios.sh does.
    bun "$repo/packages/desktop-rune/engine/jsvm/hermes/build-hermes.ts" --target "$t" >/dev/null
    rustup component add rust-src --toolchain "$(sed -n 's/^channel = "\(.*\)"/\1/p' "$here/engine/rust-toolchain.toml")" >/dev/null 2>&1 || true
    (cd "$here/engine" && CARGO_TARGET_DIR="$target_dir" RUSTC_BOOTSTRAP=1 cargo rustc -Zbuild-std \
      --config "target.$t.rustflags=[\"-Zhas-thread-local\", \"-Ztls-model=global-dynamic\"]" \
      --lib --crate-type cdylib --profile "$profile" --target "$t")
  fi
  mkdir -p "$out/jniLibs/$abi"
  "$strip" --strip-debug -o "$out/jniLibs/$abi/libstella_mobile_engine.so" "$target_dir/$t/$profile/libstella_mobile_engine.so"
done

if [[ $release == 1 ]]; then
  # Only the prod backend and the checked-in renderer env: no VITE_/NEXT_PUBLIC_ setting from this
  # shell (a dev backend, another Apps host) reaches a store bundle.
  rm -rf "$out/js"
  env $(env | sed -n 's/^\(\(VITE\|NEXT_PUBLIC\|STELLA_JS\)_[A-Za-z0-9_]*\)=.*/-u \1/p') \
    bun "$here/js/build.ts" --out "$out/js" --backend prod
  grep -q "stella-v2-cloud-builder-prod.fromyou.workers.dev" "$out/js/app.js" || { echo "the bundle doesn't name the prod backend" >&2; exit 1; }
  if grep -q "stella-v2-cloud-builder-dev.fromyou.workers.dev" "$out/js/app.js"; then echo "the bundle names the dev backend" >&2; exit 1; fi
  echo prod > "$out/js.backend"
elif [[ $skip_js == 0 ]]; then
  backend="${STELLA_MOBILE_BACKEND:-$([[ $profile == dist ]] && echo prod || echo dev)}"
  bun "$here/js/build.ts" --out "$out/js" --backend "$backend"
  # Which backend the bundle talks to, so a later --skip-js build can tell what it reuses.
  echo "$backend" > "$out/js.backend"
fi
find "$out/assets" -mindepth 1 -delete 2>/dev/null || true
mkdir -p "$out/assets/fonts"
cp "$out/js/app.js" "$out/assets/app.js"
cp "$repo"/packages/desktop-rune/ui/theme/fonts/*.ttf "$out/assets/fonts/"
[[ -d "$out/js/assets" ]] && cp -R "$out/js/assets" "$out/assets/assets"
# This binary's native ABI, the baked JS's version and its OTA channel (Ota.kt, scripts/ota.ts).
bun "$here/scripts/ota.ts" base android --js "$out/js" --backend "$(cat "$out/js.backend" 2>/dev/null || echo none)" > "$out/assets/ota-base.json"
# Javet's V8 (15.8) reads its Intl data from a file: Chromium's ICU 78 data for Android, at the
# ICU revision V8 15.8.62.52 pins in its DEPS.
icu_rev=2a51536dfb3b448bdf3dae70c782ea2879c90904
icu="$out/cache/icudtl-$icu_rev.dat"
if [[ ! -s "$icu" ]]; then
  mkdir -p "$out/cache"
  curl -fsSL "https://chromium.googlesource.com/chromium/deps/icu.git/+/$icu_rev/android/icudtl.dat?format=TEXT" | base64 -d > "$icu.part"
  mv "$icu.part" "$icu"
fi
cp "$icu" "$out/assets/icudtl.dat"

if [[ $release == 1 ]]; then
  (cd "$here/android" && ./gradlew -q bundleRelease)
  aab_built="$here/android/app/build/outputs/bundle/release/app-release.aab"
  mkdir -p "$out/out"
  aab="$out/out/stella-$version_name-$version_code.aab"
  cp "$aab_built" "$aab"
  mapping="$here/android/app/build/outputs/mapping/release/mapping.txt"
  [[ -s "$mapping" ]] || { echo "R8 wrote no mapping at $mapping" >&2; exit 1; }
  cp "$mapping" "${aab%.aab}-mapping.txt"
  "$here/scripts/check-android-bundle.sh" "$aab" com.fromyou.stella "$version_code"
  echo "built $aab ($(du -h "$aab" | cut -f1); version $version_name ($version_code)); R8 mapping ${aab%.aab}-mapping.txt"
  echo "native ABI $(sed -n 's/.*"abi":"\([^"]*\)".*/\1/p' "$out/assets/ota-base.json") (publish OTAs for this binary with --native-ref $(git -C "$here" rev-parse HEAD))"
  exit 0
fi

# Development APKs are always the debug variant (the release one needs the upload key).
(cd "$here/android" && ./gradlew -q assembleDebug -Pstella.minifyDebug=$([[ $minify == 1 ]] && echo true || echo false))
apk="$here/android/app/build/outputs/apk/debug/app-debug.apk"
echo "built $apk ($(du -h "$apk" | cut -f1); js $(du -h "$out/assets/app.js" | cut -f1); ota $(cat "$out/assets/ota-base.json"))"

if [[ $install == 1 ]]; then
  adb install -r -t "$apk" >/dev/null
  if [[ $launch == 1 ]]; then
    adb shell am force-stop com.stella.rune.dev
    extra=(); [[ -n "$ui" ]] && extra=(--es STELLA_PHONE_UI "$ui")
    adb shell am start -W -n com.stella.rune.dev/com.stella.rune.MainActivity "${extra[@]}" >/dev/null
  fi
fi
