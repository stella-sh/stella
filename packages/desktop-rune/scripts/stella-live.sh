#!/bin/zsh
# Opens Stella Live control in a copy of its own, beside the installed Stella. Keep it as ~/.local/bin/stella-live.
# The two keys are files only the owner can read, in ~/.config/stella-live: fireworks.key and openrouter.key.
# Turns are logged to live-trace.jsonl in the copy's data folder, on this Mac only; the switch on its card turns that off.
#   stella-live          open it, then press Control+Shift+Space in any app
#   stella-live stop     close it
#   stella-live new      only when its folder is gone: start over with an empty one
# Its folder is /Users/Shared/live/sr-stella-live: outside the shared folder of test copies (/tmp/srr-<uid>), which
# test starts clean up. A folder still in the old place moves here by itself once the copy is closed.
set -eu
REPO="${STELLA_LIVE_REPO:-$HOME/projects/stella-live-jarvis}"
KEY="${STELLA_LIVE_KEYS:-$HOME/.config/stella-live}/fireworks.key"
LOG="${STELLA_LIVE_LOG:-/tmp/stella-live.log}"
export RUNE_LIVE_TRACE=1 STELLA_RUNE_RUN="${STELLA_LIVE_RUN:-stella-live}" STELLA_VERIFY_OWNER_PID=none
unset STELLA_TASK_PROCESS_LEDGER STELLA_TASK_PROCESS_OWNER RUNE_LIVE_CONTROL_ONLY RUNE_TEST_MIC_TAPE 2>/dev/null || true
cd "$REPO"
s() { bun packages/desktop-rune/scripts/session.ts "$@"; }

OLD_ROOT="${STELLA_LIVE_OLD_ROOT:-/tmp/srr-$UID}"
NEW_ROOT="${STELLA_LIVE_ROOT:-/Users/Shared/live}"
OLD="$OLD_ROOT/sr-$STELLA_RUNE_RUN"
NEW="$NEW_ROOT/sr-$STELLA_RUNE_RUN"
# Whether a process this folder's copy recorded still runs. In doubt it counts as running, and nothing moves.
running() {
  bun -e '
    const fs = require("node:fs"), [dir, run] = process.argv.slice(-2);
    const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch (e) { if (e.code === "ENOENT") return "{}"; process.exit(0); } };
    const parse = (f) => { try { return JSON.parse(read(f)); } catch { process.exit(0); } };
    const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
    const record = parse(`${process.env.HOME}/.cache/stella-verify/run-control/${run}.json`);
    const here = record.mark && real(record.mark.split("#")[0]) === real(dir);
    const pids = [...Object.values(parse(`${dir}/run.json`).pids ?? {}), ...(here ? [...Object.values(record.pids ?? {}), record.state === "starting" ? record.starter?.pid : 0] : [])];
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
    process.exit(pids.some((pid) => pid > 0 && alive(pid)) ? 0 : 1);
  ' "$1" "$STELLA_RUNE_RUN"
}
# /Users/Shared is open to every account on this Mac: this folder has to be the user's alone, and not a link.
own_root() {
  mkdir -p -m 700 "$NEW_ROOT" 2>/dev/null || return 1
  [[ -d "$NEW_ROOT" && ! -L "$NEW_ROOT" && -O "$NEW_ROOT" ]] && chmod 700 "$NEW_ROOT" 2>/dev/null
}
# A rename on the same disk or nothing at all: never a copy, never a delete.
move() {
  own_root || return 1
  chmod 700 "$OLD" || return 1
  bun -e 'require("node:fs").renameSync(...process.argv.slice(-2))' "$OLD" "$NEW" 2>/dev/null || return 1
  # Its home's link to its own data names the old place.
  if [[ -L "$NEW/home/.stella" ]]; then ln -sfn "$NEW/data" "$NEW/home/.stella"; fi
}
in_old() { unset STELLA_RUNE_RUNS_DIR; [[ "$OLD_ROOT" == "/tmp/srr-$UID" ]] || export STELLA_RUNE_RUNS_DIR="$OLD_ROOT"; }
in_new() {
  own_root || { echo "$NEW_ROOT isn't a folder of yours alone, so nothing was started."; exit 1; }
  export STELLA_RUNE_RUNS_DIR="$NEW_ROOT"
}
# Sets where this copy lives. `place look` moves nothing.
place() {
  if [[ -d "$OLD" ]] && running "$OLD"; then in_old; return; fi
  if [[ -d "$NEW" ]]; then
    if [[ -d "$OLD" ]]; then echo "Using $NEW. There is another folder at $OLD; it was left alone."; fi
    in_new; return
  fi
  if [[ -d "$OLD" ]]; then
    if [[ "${1:-}" == look ]]; then in_old; return; fi
    if move; then echo "Moved Live control's folder to $NEW."; in_new; return; fi
    if [[ -d "$NEW" && ! -d "$OLD" ]]; then in_new; return; fi # another start moved it meanwhile
    echo "Live control's folder couldn't move to $NEW; it stays at $OLD."; in_old; return
  fi
  return 1
}

if [[ "${1:-}" == move ]]; then # only moves a closed copy's folder, starts nothing
  place || true
  exit 0
fi

if [[ "${1:-}" == stop ]]; then
  place look || { echo "Live control isn't open."; exit 0; }
  s stop --keep-data > "$LOG" 2>&1 || { tail -5 "$LOG"; exit 1; }
  place || true
  echo "Live control is closed."
  exit 0
fi

if [[ "${1:-}" == new ]]; then
  if place; then echo "Live control still has its folder; opening that one."; else in_new; fi
elif ! place; then
  echo "Live control's folder is gone (neither $NEW nor $OLD). Nothing was started. To start over with an empty one: stella-live new"
  exit 1
fi

if s eval 'return "up"' > /dev/null 2>&1; then
  s eval 'return (await api.liveControl.open()).status' > /dev/null
  echo "Live control is open. Control+Shift+Space opens the talk-or-type field."
  exit 0
fi

echo "Starting…"
s start --account pro --show --mic ${LIVE_MIC:-real} --speakers --keep-data > "$LOG" 2>&1 || { tail -20 "$LOG"; exit 1; }
K=$(cat "$KEY")
K2=$(cat "${KEY:h}/openrouter.key")
s eval "
  await api.system.saveLlmCredential({ provider: 'fireworks', label: 'Fireworks', plaintext: '$K' });
  await api.system.saveLlmCredential({ provider: 'openrouter', label: 'OpenRouter', plaintext: '$K2' });
  // Only Live control's own shortcut: the others belong to the Stella that is always there.
  await api.dictation?.setShortcut?.('');
  for (const key of ['Alt+Shift+S', 'Control+Alt+S', await api.voice?.getRtcShortcut?.()].filter(Boolean)) electron.globalShortcut.unregister(key);
  electron.BrowserWindow.getAllWindows()[0]?.hide();
  return (await api.liveControl.open()).status;
" > "$LOG" 2>&1 || { sed -E 's/(fw_|sk-or-)[A-Za-z0-9-]+/key/g' "$LOG" | tail -5; exit 1; }
echo "Live control is open at the top of the screen. Talk, or type in its field."
echo "Control+Shift+Space opens the field in any app. Escape twice ends the session."
echo "To close it for good: stella-live stop"