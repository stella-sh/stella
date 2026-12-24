#!/usr/bin/env bash
# Checks an Android App Bundle the way Play will take it: its package and version code, who signed
# it, and that every native library loads on 16 KB-page devices, in the bundle and in each APK Play
# would make from it (ELF segments aligned to 16 KB, stored uncompressed at 16 KB zip offsets), and
# that the app has our icon (without one Android shows its generic robot; 1.1.7 to 1.3.0 shipped so).
#   scripts/check-android-bundle.sh <app.aab> [package] [version code]
# STELLA_UPLOAD_CERT_SHA256 (the upload certificate's SHA-256, as Play Console shows it) makes a
# different signer an error.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
source "$here/scripts/android-env.sh"
aab="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
want_package="${2:-}"; want_code="${3:-}"
bt_version=1.18.3
bt_sha=a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29
bt="$here/build/android/cache/bundletool-$bt_version.jar"
if [[ ! -s "$bt" ]]; then
  mkdir -p "$(dirname "$bt")"
  curl -fsSL -o "$bt.part" "https://github.com/google/bundletool/releases/download/$bt_version/bundletool-all-$bt_version.jar"
  echo "$bt_sha  $bt.part" | sha256sum -c --quiet
  mv "$bt.part" "$bt"
fi
build_tools="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)"
readelf="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-readelf"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fail=0
bad() { echo "  FAIL $*"; fail=1; }

echo "== $(basename "$aab")"
package="$(java -jar "$bt" dump manifest --bundle "$aab" --xpath /manifest/@package)"
code="$(java -jar "$bt" dump manifest --bundle "$aab" --xpath /manifest/@android:versionCode)"
name="$(java -jar "$bt" dump manifest --bundle "$aab" --xpath /manifest/@android:versionName)"
echo "package $package, version $name ($code)"
[[ -z "$want_package" || "$package" == "$want_package" ]] || bad "package is $package, not $want_package"
[[ -z "$want_code" || "$code" == "$want_code" ]] || bad "version code is $code, not $want_code"
(( code > 30 )) || bad "version code $code isn't above the listing's last (30)"

# The launcher icon: named in the manifest, and in the bundle as the adaptive icon with its layers.
icon="$(java -jar "$bt" dump manifest --bundle "$aab" --xpath /manifest/application/@android:icon 2>/dev/null || true)"
[[ -n "$icon" ]] || bad "the manifest names no app icon"
icon_missing=0
for entry in mipmap-anydpi-v26/ic_launcher.xml drawable/ic_launcher_foreground.xml drawable/ic_launcher_monochrome.xml; do
  unzip -l "$aab" | grep "base/res/$entry\$" >/dev/null || { bad "the bundle has no $entry"; icon_missing=1; }
done
if [[ -n "$icon" && $icon_missing == 0 ]]; then
  java -jar "$bt" dump resources --bundle "$aab" --resource mipmap/ic_launcher >"$work/icon.txt"
  id="$(grep -oE '0x[0-9a-f]{8}' "$work/icon.txt" | head -1 || true)"
  [[ -n "$id" && ( "$icon" == *"$id"* || "$icon" == *"$((id))"* || "$icon" == *mipmap/ic_launcher* ) ]] && echo "app icon ic_launcher" || bad "the app icon is $icon, not our ic_launcher"
fi

cert="$(keytool -printcert -jarfile "$aab" 2>/dev/null || true)"
owner="$(sed -n 's/^Owner: //p' <<<"$cert" | head -1)"
sha="$(sed -n 's/^[[:space:]]*SHA256: //p' <<<"$cert" | head -1)"
if [[ -z "$sha" ]]; then bad "the bundle isn't signed"; else
  echo "signed by $owner"
  echo "  SHA-256 $sha"
  [[ "$owner" != *"Android Debug"* ]] || bad "signed with the debug key"
  if [[ -n "${STELLA_UPLOAD_CERT_SHA256:-}" ]]; then
    norm() { tr -d ':[:space:]' <<<"$1" | tr a-f A-F; }
    [[ "$(norm "$sha")" == "$(norm "$STELLA_UPLOAD_CERT_SHA256")" ]] && echo "  matches the upload certificate" || bad "not the upload certificate ($STELLA_UPLOAD_CERT_SHA256)"
  fi
fi

# Every LOAD segment of every library aligned to at least 16 KB.
elf_check() {
  local so="$1" label="$2" aligns min
  aligns="$("$readelf" -lW "$so" | awk '$1=="LOAD"{print $NF}')"
  min="$(for a in $aligns; do printf '%d\n' "$a"; done | sort -n | head -1)"
  if [[ -z "$min" ]]; then bad "$label: no LOAD segments"; elif (( min < 16384 )); then bad "$label: segments aligned to $min bytes"; else echo "  ok  $label (segments $((min / 1024)) KB)"; fi
}
echo "native libraries in the bundle:"
mkdir -p "$work/aab"
unzip -q "$aab" '*/lib/*' -d "$work/aab" 2>/dev/null || true
libs=$(cd "$work/aab" && find . -name '*.so' | sed 's|^\./||' | sort)
[[ -n "$libs" ]] || bad "no native libraries in the bundle"
for so in $libs; do elf_check "$work/aab/$so" "$so"; done
for abi in armeabi-v7a x86; do
  ! grep -q "/lib/$abi/" <<<"$libs" || bad "32-bit $abi libraries in the bundle"
done

# The APKs Play makes from it: libraries stored uncompressed at 16 KB offsets (zipalign -P 16).
java -jar "$bt" build-apks --bundle "$aab" --output "$work/app.apks" --mode default >/dev/null
mkdir -p "$work/apks"
unzip -q "$work/app.apks" -d "$work/apks"
echo "APKs Play would make:"
for apk in $(cd "$work/apks" && find . -name '*.apk' | sed 's|^\./||' | sort); do
  if ! unzip -l "$work/apks/$apk" | grep -q '\.so$'; then continue; fi
  if "$build_tools/zipalign" -c -P 16 4 "$work/apks/$apk" >/dev/null 2>&1; then
    echo "  ok  $apk (16 KB zip alignment)"
  else
    bad "$apk: libraries not at 16 KB zip offsets"
  fi
  if unzip -v "$work/apks/$apk" | awk '/\.so$/ && $2 != "Stored" {found=1} END {exit !found}'; then bad "$apk: compressed libraries"; fi
done

if [[ $fail == 1 ]]; then echo "the bundle isn't ready for Play" >&2; exit 1; fi
echo "the bundle passes"
