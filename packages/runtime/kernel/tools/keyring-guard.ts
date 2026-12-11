/**
 * Linux agent shells: Stella's shell shims stand in for keyring daemons and private session buses on PATH,
 * so a test a task writes can never start a keyring on the user's real one. Agent shells export XDG_DATA_HOME (and the other XDG
 * folders) pointing at the real home, which outlive a HOME change: a throwaway gnome-keyring started with
 * only HOME changed once saved its "login" keyring into the real ~/.local/share/keyrings, and the user's
 * own daemon then kept asking for a password nobody knew. The same rule is `keyringDaemonRefusal` in
 * .agents/skills/verify-stella/cli/isolation.mjs, whose scripts/isolated-session.mjs is the isolated way.
 */

/**
 * Daemons that keep a keyring under XDG_DATA_HOME (gnome-keyring: keyrings/, kwallet: kwalletd/), and the
 * private session buses a test starts: a standard session bus activates org.freedesktop.secrets by itself
 * (/usr/share/dbus-1/services, an absolute path no shim sees) in the bus's environment, so a private bus
 * with the real XDG folders starts a keyring daemon on the real keyring as soon as anything asks for one.
 */
export const KEYRING_DAEMON_COMMANDS = ["gnome-keyring-daemon", "kwalletd5", "kwalletd6", "dbus-run-session", "dbus-launch", "dbus-daemon"] as const;

const KEYRING_GUARD_GUIDANCE = [
  "A test keyring or private session bus needs every per-user folder under its own temp root, not just another HOME:",
  "  node <stella-v2>/.agents/skills/verify-stella/scripts/isolated-session.mjs --keyring -- <your test>",
  "(HOME, XDG_DATA_HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, XDG_RUNTIME_DIR and the bus all under a temp root outside the home), or `env -i` with all of them set.",
  "The user's real keyring and its daemon are theirs: never start, replace or unlock them from a task.",
].join("\n");

export const buildUnixKeyringDaemonShimScript = (): string =>
  [
    "#!/bin/sh",
    "# Stella keyring guard (STELLA_KEYRING_GUARD): refuses a keyring daemon that would reach the real keyring.",
    '__stella_name=${0##*/}',
    '__stella_uid=$(id -u)',
    '__stella_home=$(getent passwd "$__stella_uid" 2>/dev/null | cut -d: -f6)',
    '[ -n "$__stella_home" ] || __stella_home=$(cd ~ 2>/dev/null && pwd -P)',
    '__stella_resolve() { realpath -m -- "$1" 2>/dev/null || printf "%s" "$1"; }',
    '__stella_inside() { case "$(__stella_resolve "$1")/" in "$(__stella_resolve "$2")"/*) return 0 ;; esac; return 1; }',
    '__stella_data=${XDG_DATA_HOME:-}',
    'case "$__stella_data" in /*) ;; *) __stella_data="${HOME:-$__stella_home}/.local/share" ;; esac',
    '__stella_real_run="/run/user/$__stella_uid"',
    "__stella_why=",
    "__stella_bus_check=1",
    '__stella_check=1',
    'case "$__stella_name" in',
    "  dbus-run-session|dbus-launch) __stella_bus_check=0 ;;",
    // dbus-daemon with its own --config-file (the harness's buses, with no service folders) is fine;
    // --session reads the standard session config, which activates services.
    '  dbus-daemon) __stella_bus_check=0; __stella_check=0; for __stella_arg in "$@"; do [ "$__stella_arg" = --session ] && __stella_check=1; done ;;',
    "esac",
    'if [ "$__stella_check" = 0 ]; then :',
    'elif [ -n "$__stella_home" ] && __stella_inside "$__stella_data" "$__stella_home"; then',
    '  __stella_why="its data folder ($__stella_data) is inside the real home $__stella_home"',
    'elif [ -n "${XDG_RUNTIME_DIR:-}" ] && __stella_inside "$XDG_RUNTIME_DIR" "$__stella_real_run"; then',
    '  __stella_why="it would use the real runtime folder $__stella_real_run, where the user\'s keyring daemon listens"',
    'elif [ "$__stella_bus_check" = 1 ]; then',
    '  case "${DBUS_SESSION_BUS_ADDRESS:-}" in',
    '    "") __stella_why="it has no private session bus (DBUS_SESSION_BUS_ADDRESS is unset)" ;;',
    '    *"$__stella_real_run/"*) __stella_why="it would register on the user\'s real session bus" ;;',
    "  esac",
    "fi",
    'if [ -n "$__stella_why" ]; then',
    '  printf "%s\\n" "Stella blocked $__stella_name: $__stella_why." >&2',
    "  cat >&2 <<'__STELLA_KEYRING_GUIDANCE__'",
    KEYRING_GUARD_GUIDANCE,
    "__STELLA_KEYRING_GUIDANCE__",
    "  exit 1",
    "fi",
    "__stella_ifs=$IFS",
    "IFS=:",
    "for __stella_dir in $PATH; do",
    '  case "$__stella_dir" in */shell-shims) continue ;; esac',
    '  if [ -x "$__stella_dir/$__stella_name" ] && ! [ "$__stella_dir/$__stella_name" -ef "$0" ]; then',
    "    IFS=$__stella_ifs",
    '    exec "$__stella_dir/$__stella_name" "$@"',
    "  fi",
    "done",
    "IFS=$__stella_ifs",
    'echo "$__stella_name: command not found" >&2',
    "exit 127",
    "",
  ].join("\n");
