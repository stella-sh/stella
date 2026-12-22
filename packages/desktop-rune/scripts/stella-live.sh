#!/bin/zsh
# Opens Stella Live control in a copy of its own, beside the installed Stella. Keep it as ~/.local/bin/stella-live.
# The two keys are files only the owner can read, in ~/.config/stella-live: fireworks.key and openrouter.key.
# Turns are logged to live-trace.jsonl in the copy's data folder, on this Mac only; the switch on its card turns that off.
#   stella-live          open it, then press Control+Shift+Space in any app
#   stella-live stop     close it
set -eu
REPO="${STELLA_LIVE_REPO:-$HOME/projects/stella-live-jarvis}"
KEY="$HOME/.config/stella-live/fireworks.key"
LOG="/tmp/stella-live.log"
export RUNE_LIVE_TRACE=1 STELLA_RUNE_RUN=stella-live STELLA_VERIFY_OWNER_PID=none
unset STELLA_TASK_PROCESS_LEDGER STELLA_TASK_PROCESS_OWNER RUNE_LIVE_CONTROL_ONLY RUNE_TEST_MIC_TAPE 2>/dev/null || true
cd "$REPO"
s() { bun packages/desktop-rune/scripts/session.ts "$@"; }

if [[ "${1:-}" == stop ]]; then
  s stop --keep-data > "$LOG" 2>&1 || { tail -5 "$LOG"; exit 1; }
  echo "Live control is closed."
  exit 0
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