#!/usr/bin/env bash
set -euo pipefail

skill_dir="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo_root="$(cd -P "$skill_dir/../../.." && pwd)"
run_dir="$skill_dir/.run"
sim_state="$run_dir/ios-simulator"
xcodebuildmcp_version="${STELLA_XCODEBUILDMCP_VERSION:-2.7.0}"
system_path="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
mac_repo="${STELLA_IOS_MAC_REPO:-$repo_root}"
mac_path="$HOME/.bun/bin:$system_path"
sim_profile_source="$skill_dir/scripts/ios-sim-profile.json"
max_booted="${STELLA_IOS_MAX_BOOTED:-4}"
rune_bundle_id="${STELLA_IOS_BUNDLE_ID:-com.stella.rune.dev}"

usage() {
  cat <<'EOF'
Usage: .agents/skills/verify-stella/scripts/control-stella-ios.sh <command> [options]

Runs on the Mac. An agent elsewhere moves itself to the Mac for iOS work.

Commands:
  doctor
  mcp-doctor
  devices
  boot [udid] [--except <categories>] [--stock]
                      slims the device with simslim (ios-sim-profile.json) before booting it
  sign-in [--plan pro|plus|max|free] [--email <name>@test.stella.local] [--bundle <id>]
                      mints a dev test account and relaunches the installed Rune dev app (com.stella.rune.dev) with STELLA_OTT;
                      the app signs in after launch, so check the screen before relying on it
  logs                the Rune app's system log and its Documents/engine.log (tokens redacted)
  info
  app-status [bundle-id]
  uninstall [bundle-id]
  frame --path <local-png>
  screen --path <local-png>
  windows
  click <screen-x> <screen-y>
  type <text>
  key <key-name>
  open-url <stella-rune://… | stella://…>
                      only while the app is closed: on a running app iOS asks "Open in …?" and blocks input
  launch [bundle-id]
  shutdown
EOF
}

if [[ "$(uname -s)" != Darwin && "${1:-}" != "" ]]; then
  printf 'control-stella-ios runs on the Mac. Move this agent to the Mac and run it there.\n' >&2
  exit 2
fi

run_zsh() {
  {
    printf 'export PATH=%q\n' "$mac_path"
    /bin/cat
  } | /bin/zsh -s -- "$@"
}

target_udid() {
  local recorded=""
  if [[ -f "$sim_state" ]]; then
    recorded="$(read_state_value "$sim_state" UDID)"
  fi
  if [[ -n "$recorded" ]]; then
    printf '%s\n' "$recorded"
  else
    printf 'booted\n'
  fi
}

open_url() {
  run_zsh "$1" "$(target_udid)" <<'REMOTE'
set -eu
/usr/bin/xcrun simctl openurl "$2" "$1"
REMOTE
}

require_repo_root() {
  git -C "$repo_root" rev-parse --show-toplevel 2>/dev/null
}

read_state_value() {
  local file="$1"
  local key="$2"
  sed -n "s/^${key}=//p" "$file" | head -n 1
}

validate_udid() {
  [[ "$1" =~ ^[0-9A-Fa-f-]{36}$ ]] || {
    printf 'Invalid simulator UDID: %s\n' "$1" >&2
    exit 2
  }
}

require_screen_input() {
  if ! run_zsh <<'REMOTE'
set -eu
test "$(/usr/bin/osascript -e 'tell application "System Events" to get UI elements enabled')" = true
/usr/bin/osascript -e 'tell application "System Events" to get name of first process whose frontmost is true' >/dev/null
test -x /opt/homebrew/bin/cliclick
REMOTE
  then
    printf 'Simulator screen input is unavailable. Grant macOS Accessibility permission before using click, type, or key.\n' >&2
    exit 3
  fi
}

command="${1:-}"
if [[ -z "$command" ]]; then
  usage
  exit 0
fi
shift

case "$command" in
  doctor)
    run_zsh "$mac_repo" "$mac_path" "$xcodebuildmcp_version" <<'REMOTE'
set -eu
repo="$1"
export PATH="$2"
xcodebuildmcp_version="$3"
test -e "$repo/.git"
test -x /usr/bin/xcodebuild
test -x /usr/bin/xcrun
command -v bun >/dev/null
command -v node >/dev/null
command -v npx >/dev/null
device_count="$(xcrun simctl list devices available | awk '/iPhone/ { count += 1 } END { print count + 0 }')"
test "$device_count" -gt 0
mcp_version="$(cd /tmp && npx -y "xcodebuildmcp@$xcodebuildmcp_version" --version)"
test "$mcp_version" = "$xcodebuildmcp_version"
mcp_tools="$(cd /tmp && npx -y "xcodebuildmcp@$xcodebuildmcp_version" tools --json --workflow ui-automation)"
printf '%s' "$mcp_tools" | grep -Fq '"name": "snapshot-ui"'
printf '%s' "$mcp_tools" | grep -Fq '"name": "tap"'
printf '%s' "$mcp_tools" | grep -Fq '"name": "type-text"'
printf 'macos=%s\n' "$(sw_vers -productVersion)"
printf 'xcode=%s\n' "$(xcodebuild -version | tr '\n' ' ' | sed 's/ $//')"
printf 'bun=%s\n' "$(bun --version)"
printf 'node=%s\n' "$(node --version)"
printf 'xcodebuildmcp=%s\n' "$mcp_version"
printf 'semantic_input=yes\n'
printf 'repo=%s\n' "$repo"
printf 'repo_head=%s\n' "$(git -C "$repo" rev-parse --short HEAD)"
if test -n "$(git -C "$repo" status --porcelain)"; then
  printf 'repo_clean=no\n'
else
  printf 'repo_clean=yes\n'
fi
printf 'available_iphones=%s\n' "$device_count"
if command -v simslim >/dev/null; then
  printf 'simslim=%s\n' "$(simslim --version | awk '{ print $NF }')"
else
  printf 'simslim=missing (brew install mobai-app/tap/simslim)\n'
fi
if test "$(/usr/bin/osascript -e 'tell application "System Events" to get UI elements enabled' 2>/dev/null || true)" = true \
  && test -x /opt/homebrew/bin/cliclick; then
  printf 'screen_input=yes\n'
else
  printf 'screen_input=no\n'
fi
REMOTE
    ;;
  mcp-doctor)
    run_zsh "$xcodebuildmcp_version" <<'REMOTE'
set -eu
version="$1"
command -v node >/dev/null
command -v npx >/dev/null
actual="$(cd /tmp && npx -y "xcodebuildmcp@$version" --version)"
test "$actual" = "$version"
tools="$(cd /tmp && npx -y "xcodebuildmcp@$version" tools --json --workflow ui-automation)"
printf '%s' "$tools" | grep -Fq '"name": "snapshot-ui"'
printf '%s' "$tools" | grep -Fq '"name": "tap"'
printf '%s' "$tools" | grep -Fq '"name": "type-text"'
printf 'xcodebuildmcp=%s\n' "$actual"
printf 'mcp_transport=local-stdio\n'
printf 'workflows=simulator,ui-automation\n'
printf 'semantic_input=yes\n'
REMOTE
    ;;
  devices)
    run_zsh <<'REMOTE'
set -eu
/usr/bin/xcrun simctl list devices available
REMOTE
    ;;
  boot)
    requested_udid=""
    sim_stock="${STELLA_IOS_SIM_STOCK:-0}"
    sim_except="${STELLA_IOS_SIM_EXCEPT:-}"
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --stock) sim_stock=1 ;;
        --except)
          sim_except="${2:-}"
          [[ "$sim_except" =~ ^[a-z,-]+$ ]] || {
            printf '--except takes comma-separated simslim category ids (see `simslim profiles`)\n' >&2
            exit 2
          }
          shift
          ;;
        -*)
          printf 'Unknown boot option: %s\n' "$1" >&2
          exit 2
          ;;
        *)
          validate_udid "$1"
          requested_udid="$1"
          ;;
      esac
      shift
    done
    mkdir -p "$run_dir"
    slim_profile=""
    if [[ "$sim_stock" != "1" ]]; then
      slim_profile="$run_dir/ios-sim-profile.json"
      node -e '
        const fs = require("fs");
        const [src, dest, extra] = process.argv.slice(1);
        const profile = JSON.parse(fs.readFileSync(src, "utf8"));
        const more = extra.split(",").filter(Boolean);
        if (more.length) {
          profile.name = `${profile.name}+${more.join("+")}`;
          profile.except = [...new Set([...(profile.except ?? []), ...more])];
        }
        fs.writeFileSync(dest, JSON.stringify(profile, null, 2) + "\n");
      ' "$sim_profile_source" "$slim_profile" "$sim_except"
    fi
    boot_result="$(run_zsh "$requested_udid" "$max_booted" "$slim_profile" <<'REMOTE'
set -eu
udid="$1"
max_booted="$2"
profile="$3"
if test -z "$udid"; then
  udid="$(/usr/bin/xcrun simctl list devices available | /usr/bin/awk -F '[()]' '/iPhone/ && !/iPhone Air/ { print $2; exit }')"
fi
test -n "$udid"
if test -n "$profile" && ! command -v simslim >/dev/null; then
  printf 'simslim is not installed, and every simulator this helper boots is slimmed first. Install it with `brew install mobai-app/tap/simslim`, or pass --stock for a check that needs a stock simulator.\n' >&2
  exit 3
fi
if /usr/bin/xcrun simctl list devices booted | /usr/bin/grep -Fq "$udid"; then
  started=0
  if test -n "$profile"; then
    if simslim verify "$udid" --profile "$profile" >/dev/null 2>&1; then
      slim="$(/usr/bin/sed -n 's/.*"name": *"\([^"]*\)".*/\1/p' "$profile")"
    else
      slim=drift
      printf 'Device %s was already booted and is not in the slim profile; it was left as is. Shut it down and boot it again through this helper to slim it.\n' "$udid" >&2
    fi
  else
    slim=unchanged
  fi
else
  booted="$(/usr/bin/xcrun simctl list devices booted | /usr/bin/grep -E '\(Booted\)' | /usr/bin/sed -E 's/^ *//' || true)"
  count="$(printf '%s\n' "$booted" | /usr/bin/grep -cE '^(iPhone|iPad)' || true)"
  if test "$count" -ge "$max_booted"; then
    printf 'Refusing to boot: %s agent simulators are already booted and this Mac runs at most %s slim ones at once. Booted now:\n%s\nUse one of those if it is yours (boot <udid>), wait for its owner, or ask. STELLA_IOS_MAX_BOOTED overrides the cap.\n' "$count" "$max_booted" "$booted" >&2
    exit 3
  fi
  if test -z "$profile" && test "$count" -ge 2; then
    printf 'Refusing a --stock boot with %s agent simulators already up: a stock simulator costs about three slim ones. Wait for one to shut down, or ask.\n' "$count" >&2
    exit 3
  fi
  if test -n "$profile"; then
    simslim on "$udid" --profile "$profile" --preserve-boot-state >&2
    slim="$(/usr/bin/sed -n 's/.*"name": *"\([^"]*\)".*/\1/p' "$profile")"
  else
    if command -v simslim >/dev/null; then
      simslim off "$udid" --preserve-boot-state >&2
    fi
    slim=stock
  fi
  /usr/bin/xcrun simctl boot "$udid"
  started=1
fi
/usr/bin/xcrun simctl bootstatus "$udid" -b >&2
/usr/bin/open -a Simulator --args -CurrentDeviceUDID "$udid"
printf '%s|%s|%s\n' "$udid" "$started" "$slim"
REMOTE
)"
    boot_udid="${boot_result%%|*}"
    boot_rest="${boot_result#*|}"
    boot_started="${boot_rest%%|*}"
    boot_slim="${boot_rest#*|}"
    validate_udid "$boot_udid"
    if [[ "$boot_started" == "0" && -f "$sim_state" ]] \
      && [[ "$(read_state_value "$sim_state" UDID)" == "$boot_udid" ]] \
      && [[ "$(read_state_value "$sim_state" STARTED)" == "1" ]]; then
      boot_started=1
    fi
    printf 'UDID=%s\nSTARTED=%s\nSLIM=%s\n' "$boot_udid" "$boot_started" "$boot_slim" >"$sim_state"
    printf 'udid=%s\nstarted_by_helper=%s\nslim=%s\n' "$boot_udid" "$boot_started" "$boot_slim"
    ;;
  sign-in)
    bundle_id="$rune_bundle_id"
    mint_args=()
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == --bundle ]]; then
        bundle_id="${2:-}"
        shift 2 || shift
      else
        mint_args+=("$1")
        shift
      fi
    done
    [[ "$bundle_id" =~ ^[A-Za-z0-9.-]+$ ]] || {
      printf 'Invalid bundle identifier\n' >&2
      exit 2
    }
    minted="$(node "$skill_dir/scripts/mobile-test-session.mjs" ${mint_args[@]+"${mint_args[@]}"})"
    ott="$(printf '%s' "$minted" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).ott ?? "")')"
    [[ -n "$ott" ]] || {
      printf 'No one-time token minted.\n' >&2
      exit 2
    }
    run_zsh "$bundle_id" "$(target_udid)" "$ott" <<'REMOTE'
set -eu
/usr/bin/xcrun simctl get_app_container "$2" "$1" >/dev/null 2>&1 || {
  printf '%s is not installed on %s: build-ios.sh --install <udid> first.\n' "$1" "$2" >&2
  exit 2
}
/usr/bin/xcrun simctl terminate "$2" "$1" >/dev/null 2>&1 || true
SIMCTL_CHILD_STELLA_OTT="$3" /usr/bin/xcrun simctl launch "$2" "$1" >/dev/null
REMOTE
    printf '%s' "$minted" | node -e 'const p = JSON.parse(require("fs").readFileSync(0, "utf8")); process.stdout.write(`launched_with_token=yes\nsigned_in=unverified\nemail=${p.email}\nowner_id=${p.ownerId}\nplan=${p.plan}\n`)'
    ;;
  info)
    printf 'mac_repo=%s\n' "$mac_repo"
    if [[ -f "$sim_state" ]]; then
      cat "$sim_state"
    else
      printf 'simulator=not-recorded\n'
    fi
    ;;
  app-status)
    bundle_id="${1:-$rune_bundle_id}"
    [[ "$bundle_id" =~ ^[A-Za-z0-9.-]+$ ]] || {
      printf 'Invalid bundle identifier\n' >&2
      exit 2
    }
    run_zsh "$bundle_id" "$(target_udid)" <<'REMOTE'
set -eu
bundle="$1"
udid="$2"
if container="$(/usr/bin/xcrun simctl get_app_container "$udid" "$bundle" 2>/dev/null)"; then
  printf 'installed=yes\nbundle_path=%s\n' "$container"
  printf 'bundle_built=%s\n' "$(/bin/date -r "$container" '+%Y-%m-%dT%H:%M:%S')"
  data="$(/usr/bin/xcrun simctl get_app_container "$udid" "$bundle" data 2>/dev/null || true)"
  if test -n "$data"; then
    printf 'data_path=%s\n' "$data"
    printf 'data_changed=%s\n' "$(/bin/date -r "$data" '+%Y-%m-%dT%H:%M:%S')"
  fi
else
  printf 'installed=no\n'
fi
REMOTE
    ;;
  uninstall)
    bundle_id="${1:-$rune_bundle_id}"
    [[ "$bundle_id" =~ ^[A-Za-z0-9.-]+$ ]] || {
      printf 'Invalid bundle identifier\n' >&2
      exit 2
    }
    test -f "$sim_state" || {
      printf 'No simulator recorded. Run boot first.\n' >&2
      exit 2
    }
    boot_udid="$(read_state_value "$sim_state" UDID)"
    validate_udid "$boot_udid"
    run_zsh "$bundle_id" "$boot_udid" <<'REMOTE'
set -eu
/usr/bin/xcrun simctl uninstall "$2" "$1"
REMOTE
    printf 'uninstalled=%s\nudid=%s\n' "$bundle_id" "$boot_udid"
    ;;
  frame|screen)
    [[ "${1:-}" == "--path" && -n "${2:-}" ]] || {
      printf '%s requires --path <local-png>\n' "$command" >&2
      exit 2
    }
    local_path="$2"
    mkdir -p "$(dirname "$local_path")"
    if [[ "$command" == "frame" ]]; then
      remote_file="$(run_zsh "$(target_udid)" <<'REMOTE'
set -eu
path="/tmp/stella-ios-frame-$$.png"
/usr/bin/xcrun simctl io "$1" screenshot "$path" >&2
printf '%s\n' "$path"
REMOTE
)"
    else
      remote_file="$(run_zsh <<'REMOTE'
set -eu
path="/tmp/stella-ios-screen-$$.png"
/usr/sbin/screencapture -x "$path"
printf '%s\n' "$path"
REMOTE
)"
    fi
    [[ "$remote_file" =~ ^/tmp/stella-ios-(frame|screen)-[0-9]+\.png$ ]] || {
      printf 'Unexpected remote screenshot path: %s\n' "$remote_file" >&2
      exit 2
    }
    /bin/cp -- "$remote_file" "$local_path"
    if [[ "$command" == "screen" ]]; then
      screen_metrics="$(run_zsh "$remote_file" <<'REMOTE'
set -eu
/usr/bin/sips -g pixelWidth -g pixelHeight "$1" | /usr/bin/awk '/pixelWidth/ { w = $2 } /pixelHeight/ { h = $2 } END { printf "%d %d\n", w, h }'
/usr/bin/osascript -e 'tell application "Finder" to get bounds of window of desktop' | /usr/bin/awk -F'[ ,]+' '{ printf "%d %d\n", $3, $4 }'
REMOTE
)"
      pixel_size="$(printf '%s\n' "$screen_metrics" | head -n 1)"
      point_size="$(printf '%s\n' "$screen_metrics" | tail -n 1)"
      printf 'pixel_size=%sx%s\npoint_size=%sx%s\nscale=%s\n' \
        "${pixel_size% *}" "${pixel_size#* }" "${point_size% *}" "${point_size#* }" \
        "$(awk -v px="${pixel_size% *}" -v pt="${point_size% *}" 'BEGIN { if (pt > 0) printf "%.4g", px / pt; else print "unknown" }')"
      printf 'click_coordinates=points (divide pixel coordinates read from this image by scale)\n'
    fi
    run_zsh "$remote_file" <<'REMOTE'
set -eu
path="$1"
case "$path" in
  /tmp/stella-ios-frame-*.png|/tmp/stella-ios-screen-*.png) /bin/rm -f -- "$path" ;;
  *) exit 2 ;;
esac
REMOTE
    printf '%s\n' "$local_path"
    ;;
  windows)
    require_screen_input
    run_zsh "$(target_udid)" <<'REMOTE'
set -eu
udid="$1"
if test "$udid" != booted; then
  printf 'recorded_device=%s\n' "$(/usr/bin/xcrun simctl list devices available | /usr/bin/grep -F "$udid" | /usr/bin/sed -E 's/^ *//; s/ \(.*//' | /usr/bin/head -n 1)"
fi
/usr/bin/osascript <<'OSA'
tell application "System Events"
  if not (exists process "Simulator") then return "simulator_windows=0"
  set report to ""
  repeat with simulatorWindow in windows of process "Simulator"
    set windowPosition to position of simulatorWindow
    set windowSize to size of simulatorWindow
    set report to report & "window=" & (name of simulatorWindow) & " position=" & (item 1 of windowPosition) & "," & (item 2 of windowPosition) & " size=" & (item 1 of windowSize) & "x" & (item 2 of windowSize) & linefeed
  end repeat
  return report
end tell
OSA
REMOTE
    ;;
  click)
    x="${1:-}"
    y="${2:-}"
    [[ "$x" =~ ^[0-9]+$ && "$y" =~ ^[0-9]+$ ]] || {
      printf 'click requires integer screen coordinates\n' >&2
      exit 2
    }
    require_screen_input
    run_zsh "$x" "$y" <<'REMOTE'
set -eu
/usr/bin/osascript -e 'tell application "Simulator" to activate'
/bin/sleep 0.3
/opt/homebrew/bin/cliclick "c:$1,$2"
REMOTE
    ;;
  type)
    text="${1:-}"
    [[ -n "$text" ]] || {
      printf 'type requires text\n' >&2
      exit 2
    }
    require_screen_input
    run_zsh "$text" <<'REMOTE'
set -eu
/usr/bin/osascript -e 'tell application "Simulator" to activate'
/bin/sleep 0.3
/opt/homebrew/bin/cliclick "t:$1"
REMOTE
    ;;
  key)
    key_name="${1:-}"
    [[ "$key_name" =~ ^[A-Za-z0-9+_-]+$ ]] || {
      printf 'key requires a cliclick key name\n' >&2
      exit 2
    }
    require_screen_input
    run_zsh "$key_name" <<'REMOTE'
set -eu
/usr/bin/osascript -e 'tell application "Simulator" to activate'
/bin/sleep 0.3
/opt/homebrew/bin/cliclick "kp:$1"
REMOTE
    ;;
  open-url)
    url="${1:-}"
    [[ "$url" == stella-rune://* || "$url" == stella://* ]] || {
      printf 'Refusing unsupported URL scheme: %s\n' "$url" >&2
      exit 2
    }
    open_url "$url"
    ;;
  launch)
    bundle_id="${1:-$rune_bundle_id}"
    [[ "$bundle_id" =~ ^[A-Za-z0-9.-]+$ ]] || {
      printf 'Invalid bundle identifier\n' >&2
      exit 2
    }
    run_zsh "$bundle_id" "$(target_udid)" <<'REMOTE'
set -eu
/usr/bin/xcrun simctl launch "$2" "$1"
REMOTE
    ;;
  logs)
    run_zsh "$(target_udid)" "$rune_bundle_id" <<'REMOTE'
set -eu
{
  /usr/bin/xcrun simctl spawn "$1" log show --last 5m --style compact --predicate 'process == "StellaRune"' | /usr/bin/tail -n 200
  data="$(/usr/bin/xcrun simctl get_app_container "$1" "$2" data 2>/dev/null || true)"
  if test -n "$data" && test -f "$data/Documents/engine.log"; then
    printf -- '--- %s Documents/engine.log ---\n' "$2"
    /usr/bin/tail -n 200 "$data/Documents/engine.log"
  fi
} \
  | /usr/bin/sed -E 's/(ott=)[^[:space:]"<>]+/\1[REDACTED]/g; s/([Bb]earer )[A-Za-z0-9._~+/-]+=*/\1[REDACTED]/g; s/("?(oneTimeToken|token|accessToken|refreshToken|sessionToken)"?[=:] ?"?)[A-Za-z0-9._~+/-]{8,}/\1[REDACTED]/g'
REMOTE
    ;;
  shutdown)
    if [[ ! -f "$sim_state" ]]; then
      printf 'No simulator recorded.\n'
      exit 0
    fi
    boot_udid="$(read_state_value "$sim_state" UDID)"
    boot_started="$(read_state_value "$sim_state" STARTED)"
    validate_udid "$boot_udid"
    if [[ "$boot_started" == "1" ]]; then
      run_zsh "$boot_udid" <<'REMOTE'
set -eu
/usr/bin/xcrun simctl shutdown "$1"
REMOTE
      printf 'Shut down %s\n' "$boot_udid"
    else
      printf 'Left pre-existing simulator %s running.\n' "$boot_udid"
    fi
    rm -f -- "$sim_state"
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
