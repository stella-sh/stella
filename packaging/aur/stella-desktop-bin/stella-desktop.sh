#!/bin/sh
packaged=/usr/lib/stella-desktop/stella-launcher
if [ -n "${STELLA_LAUNCHER_ROOT:-}" ]; then
  root="$STELLA_LAUNCHER_ROOT"
else
  root="${XDG_DATA_HOME:-$HOME/.local/share}/stella"
fi
user="$root/bin/stella-launcher"

STELLA_LAUNCHER_PACKAGED=1
export STELLA_LAUNCHER_PACKAGED

if [ -x "$user" ]; then
  mine="$("$packaged" --version 2>/dev/null)"
  theirs="$("$user" --version 2>/dev/null)"
  case "$mine$theirs" in
    *[!0-9]*) ;;
    *)
      if [ -n "$mine" ] && [ -n "$theirs" ] && [ "$theirs" -ge "$mine" ]; then
        exec "$user" "$@"
      fi
      ;;
  esac
fi
exec "$packaged" "$@"
