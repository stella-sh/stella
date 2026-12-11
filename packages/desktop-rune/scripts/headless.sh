#!/usr/bin/env bash
# Runs the engine on a private headless Wayland display (sway on wlroots' headless backend,
# software rendering) with software Vulkan (lavapipe), so nothing opens on the user's screen. Usage:
#   scripts/headless.sh start   -> starts the compositor + engine, PIDs into $RUN
#   scripts/headless.sh shot <file.png>   -> screenshot of the private display
#   scripts/headless.sh stop    -> stops exactly the PIDs this script started
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="${RUN:-$ROOT/.run/headless}"
BIN="${BIN:-$ROOT/engine/target/release/stella-engine}"
# Stella's pinned Bun (host/services/stella-bun.ts), found by whichever bun is on PATH.
BUN="$("$(PATH=$(echo "$PATH" | tr ':' '\n' | grep -v shell-shims | paste -sd:) command -v bun)" "$ROOT/host/services/stella-bun.ts")"
W="${W:-1280}"; H="${H:-820}"
mkdir -p "$RUN"

case "${1:-}" in
  start)
    # The system's sway, or one unpacked into ~/.cache/stella-verify/sway.
    SWAY="$("$ROOT/../../.agents/skills/verify-stella/scripts/fetch-sway.sh" | tail -n 1)"
    LIBS=""; case "$SWAY" in */stella-verify/sway/usr/bin/sway) LIBS="${SWAY%/bin/sway}/lib" ;; esac
    rm -rf "$RUN/wl"; mkdir -p -m 700 "$RUN/wl"
    printf '%s\n' 'xwayland disable' "output HEADLESS-1 mode --custom $((W + 40))x$((H + 40))@60Hz position 0 0" \
      'default_border none' 'for_window [app_id=".*"] floating enable, move position 0 0' > "$RUN/sway.conf"
    env -i HOME="$HOME" PATH="$PATH" USER="${USER:-}" XDG_RUNTIME_DIR="$RUN/wl" ${LIBS:+LD_LIBRARY_PATH="$LIBS"} \
      WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_HEADLESS_OUTPUTS=1 WLR_LIBINPUT_NO_DEVICES=1 \
      "$SWAY" --unsupported-gpu -c "$RUN/sway.conf" > "$RUN/compositor.log" 2>&1 &
    echo $! > "$RUN/compositor.pid"
    for _ in $(seq 100); do [ -e "$RUN/wl/wayland-1" ] && break; sleep 0.05; done
    # Its own home and data: never the user's Stella's (its single-instance lock would hand this
    # run to the installed app).
    mkdir -p -m 700 "$RUN/home" "$RUN/data" "$RUN/user-data"
    [ -f "$RUN/storage.key" ] || (umask 077; head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' > "$RUN/storage.key")
    # isolated-session.mjs: an empty environment with HOME and every XDG folder under $RUN/home, runtime
    # folder $RUN/run and its own session bus; a HOME change alone keeps the real XDG_* (and keyring).
    "$BUN" "$ROOT/../../.agents/skills/verify-stella/scripts/isolated-session.mjs" --root "$RUN" -- \
    env WAYLAND_DISPLAY="$RUN/wl/wayland-1" VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json \
      STELLA_DATA_DIR="$RUN/data" STELLA_V2_DEV_DATA_DIR="$RUN/data" STELLA_DEV_HARNESS=1 STELLA_DEV_HARNESS_STORAGE_KEY_FILE="$RUN/storage.key" \
      STELLA_V2_DEV_USER_DATA_DIR="$RUN/user-data" STELLA_RUNE_USER_DATA_DIR="$RUN/user-data" STELLA_RUNTIME_IPC_DIR="$RUN" \
      STELLA_SAVED_VALUES_STORE=protected_file STELLA_RUNE_EXTERNAL_OPEN=log \
      STELLA_RUNE_T0="$(date +%s%3N)" STELLA_RUNE_ROOT="$ROOT" STELLA_RUNE_BUN="$BUN" \
      STELLA_RUNE_METRICS="$RUN/metrics.jsonl" STELLA_RUNE_CTL_PORT="${PORT:-0}" \
      STELLA_RUNE_W="$W" STELLA_RUNE_H="$H" ${EXTRA_ENV:-} \
      "$BIN" ${ARGS:-} > "$RUN/engine.log" 2>&1 &
    echo $! > "$RUN/engine.pid"
    echo "display $RUN/wl/wayland-1 compositor $(cat "$RUN/compositor.pid") engine $(cat "$RUN/engine.pid")"
    ;;
  shot)
    WAYLAND_DISPLAY="$RUN/wl/wayland-1" grim "${2:?file}"
    ;;
  stop)
    for f in engine compositor; do
      [ -f "$RUN/$f.pid" ] || continue
      pid="$(cat "$RUN/$f.pid")"
      if [ -e "/proc/$pid" ]; then
        kids="$(cat /proc/"$pid"/task/*/children 2>/dev/null || true)"
        kill "$pid" 2>/dev/null || true
        for k in $kids; do [ -e "/proc/$k" ] && kill "$k" 2>/dev/null || true; done
      fi
      rm -f "$RUN/$f.pid"
    done
    echo stopped
    ;;
  *) echo "usage: $0 start|shot <file>|stop"; exit 2 ;;
esac
