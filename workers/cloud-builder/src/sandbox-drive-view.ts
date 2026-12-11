import { normalizeToolWorkspaceRootLines } from "./build-session/shared/keys.js";
import { WORLD_ROOT } from "./workspace.js";

export const DRIVE_VIEW_FS_TYPE = "fuse.stella-drive";
export const DRIVE_VIEW_STORE = "/workspace/.stella-drive";
export const DRIVE_VIEW_CONTROL_DIR = "/run/stella-drive";
export const DRIVE_VIEW_DAEMON_ID = 42425;

export const DRIVE_VIEW_MOUNTED_SCRIPT = `grep -qs " ${WORLD_ROOT}/drive ${DRIVE_VIEW_FS_TYPE} " /proc/mounts`;

export const MOUNT_DRIVE_VIEW_SCRIPT = `set -u
view=${WORLD_ROOT}/drive
mounted() { grep -qs " $view ${DRIVE_VIEW_FS_TYPE} " /proc/mounts && ls -d "$view" >/dev/null 2>&1; }
if mounted; then exit 0; fi
if ! /usr/local/bin/stella-saves-fs -drive-probe </dev/null >/dev/null 2>&1; then echo "This image has no whole-Drive view." >&2; exit 1; fi
set -e
${normalizeToolWorkspaceRootLines(WORLD_ROOT).join("\n")}
if [ -L ${DRIVE_VIEW_STORE} ]; then rm -f -- ${DRIVE_VIEW_STORE}; fi
mkdir -p -m 0700 ${DRIVE_VIEW_STORE}
chown -h ${DRIVE_VIEW_DAEMON_ID}:${DRIVE_VIEW_DAEMON_ID} ${DRIVE_VIEW_STORE}
chmod 0700 ${DRIVE_VIEW_STORE}
test ! -L ${DRIVE_VIEW_STORE}
test "$(stat -c '%u:%a' ${DRIVE_VIEW_STORE})" = ${DRIVE_VIEW_DAEMON_ID}:700
mkdir -p -m 0700 ${DRIVE_VIEW_CONTROL_DIR}
chown 0:0 ${DRIVE_VIEW_CONTROL_DIR}
chmod 0700 ${DRIVE_VIEW_CONTROL_DIR}
set +e
setsid /usr/local/bin/stella-saves-fs drive --mount "$view" --store ${DRIVE_VIEW_STORE} --control ${DRIVE_VIEW_CONTROL_DIR}/control.sock --uid 42424 --gid 42424 --run-as ${DRIVE_VIEW_DAEMON_ID} \\
  </dev/null >>/run/stella-drive-view.log 2>&1 &
for _ in $(seq 1 50); do if mounted; then exit 0; fi; sleep 0.1; done
tail -c 2000 /run/stella-drive-view.log >&2
exit 1
`;