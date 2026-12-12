#!/bin/bash
# Runs inside the install's private D-Bus session (dbus-run-session): a private, unlocked Secret Service keyring,
# then the launcher as a sibling child, so the launcher never reaps the keyring as a leftover of its own.
# usage: inner.sh <launcher binary> <run dir>
L="$1"; RUN="$2"
printf stella | /usr/bin/gnome-keyring-daemon --foreground --unlock --components=secrets >"$RUN/keyring.log" 2>&1 &
kp=$!
for _ in $(seq 100); do [ -S "$XDG_RUNTIME_DIR/keyring/control" ] && break; sleep 0.05; done
[ -S "$XDG_RUNTIME_DIR/keyring/control" ] && echo "rig: keyring up" || echo "rig: keyring NOT up"
"$L" &
lp=$!
echo "$lp" > "$RUN/launcher.pid"
wait "$lp"; rc=$?
echo "rig: launcher exited rc=$rc"
# A launcher that put a newer one on trial exits once Stella is ready under it; the new launcher keeps the install's
# lock (<root>/launcher.lock) and Stella. The session (bus, keyring) stays up for as long as any process holds it.
lock="${STELLA_LAUNCHER_ROOT:-}/launcher.lock"
if [ -n "${STELLA_LAUNCHER_ROOT:-}" ] && [ -f "$lock" ]; then
  ino=$(stat -c %i "$lock")
  while grep -q " FLOCK .*:$ino " /proc/locks; do sleep 1; done
  echo "rig: no launcher holds the install's lock any more"
fi
echo "$rc" > "$RUN/launcher.exit"
kill "$kp" 2>/dev/null; wait "$kp" 2>/dev/null
exit "$rc"