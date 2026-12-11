import {
  CLOUD_TOOL_HOME,
  WORLD_UNSYNCED_PATHS,
  worldSyncMarkerPath,
} from "@stella/contracts/cloud-tool-home";
import { IN_TOOL_TREE, WORLD_ROOT } from "./workspace.js";

export const DEPENDENCY_BACKUP_MAX_BYTES = 5 * 1024 * 1024 * 1024;

export const DEPENDENCY_TRANSFER_TIMEOUT_MS = 10 * 60_000;

export const DEPENDENCY_BACKUP_DIR = "/workspace";

export const DEPENDENCY_RESTORE_ROOT = "/home/stella-host-state/dependency-restore";

export const DEPENDENCY_FOREIGN_LIMIT = 1_000;

export const dependencyBackupPrefix = (worldName: string): string =>
  `sandbox-dependencies/v1/${worldName}/`;

const TOOL_HOME = CLOUD_TOOL_HOME.slice(`${DEPENDENCY_BACKUP_DIR}/`.length);
const WORLD = WORLD_ROOT.slice(`${DEPENDENCY_BACKUP_DIR}/`.length);

const WORLD_SKIPPED = ["drive", ".stella", ...WORLD_UNSYNCED_PATHS];

const TOOL_HOME_CREDENTIALS = [
  ".ssh/",
  ".aws/",
  ".gnupg/",
  ".kube/",
  ".docker/",
  ".azure/",
  ".config/gh/",
  ".config/gcloud/",
  ".config/git/credentials",
  ".netrc",
  ".pgpass",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
];

export const DEPENDENCY_BACKUP_EXCLUDES: readonly string[] = [
  "*",
  "!*/",
  "!**/node_modules/**",
  `!/${TOOL_HOME}/**`,
  "/*",
  `!/${WORLD}/`,
  `!/${TOOL_HOME}/`,
  ...WORLD_SKIPPED.map((entry) => `/${WORLD}/${entry}/`),
  ...TOOL_HOME_CREDENTIALS.map((entry) => `/${TOOL_HOME}/${entry}`),
];

export const dependencyExcludeForPath = (relative: string): string | null => {
  if (!relative || /[\n\r]/u.test(relative)) return null;
  const escaped = relative
    .replace(/[\\*?[\]!#]/gu, (character) => `\\${character}`)
    .replace(/ +$/u, (spaces) => spaces.replace(/ /gu, "\\ "));
  return `/${escaped}`;
};

export const DEPENDENCY_PROBE_SCRIPT = `set -euo pipefail
mark=$1
previous=$2
cd ${DEPENDENCY_BACKUP_DIR}
now=$(date +%s.%3N)
if [ ! -f ${worldSyncMarkerPath(WORLD_ROOT)} ]; then jq -cn --argjson now "$now" '{state:"no_world",now:$now}'; exit 0; fi
if [ -e ${DEPENDENCY_RESTORE_ROOT} ]; then jq -cn --argjson now "$now" '{state:"restore_pending",now:$now}'; exit 0; fi
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
# A turn may still be deleting files; a vanished path is not a failure.
{ find ${WORLD} \\( ${WORLD_SKIPPED.map((entry) => `-path ${WORLD}/${entry}`).join(" -o ")} \\) -prune -o -type d -name node_modules -prune -print0 2>/dev/null || true; } | sort -z >"$work/roots"
fingerprint=$(sha256sum <"$work/roots" | cut -c1-64)
{ if [ -d ${TOOL_HOME} ]; then printf '%s\\0' ${TOOL_HOME}; fi; cat "$work/roots"; } >"$work/targets"
if [ "$mark" != 0 ] && [ "$fingerprint" = "$previous" ]; then
  newer=$(xargs -0 -r sh -c 'find "$@" -newermt "@$0" -print -quit 2>/dev/null || true' "$mark" <"$work/targets")
  if [ -z "$newer" ]; then
    jq -cn --argjson now "$now" --arg fingerprint "$fingerprint" '{state:"unchanged",now:$now,fingerprint:$fingerprint}'
    exit 0
  fi
fi
: >"$work/foreign"
bytes=0
if [ -s "$work/targets" ]; then
  bytes=$({ du -sbc --files0-from="$work/targets" 2>/dev/null || true; } | tail -n 1 | cut -f 1)
  xargs -0 -r sh -c 'find "$@" ! -user 42424 -prune -print0 2>/dev/null || true' foreign <"$work/targets" >"$work/foreign-all"
  head -z -n ${DEPENDENCY_FOREIGN_LIMIT + 1} "$work/foreign-all" >"$work/foreign"
fi
jq -cRs --argjson now "$now" --arg fingerprint "$fingerprint" --argjson bytes "\${bytes:-0}" \\
  '{state:"changed",now:$now,fingerprint:$fingerprint,bytes:$bytes,foreign:(split("\\u0000") | map(select(length > 0)))}' <"$work/foreign"
`;

export const DEPENDENCY_PLACE_TOOL_HOME_SCRIPT = `set -eu
stage=${DEPENDENCY_RESTORE_ROOT}
if [ -d "$stage/${TOOL_HOME}" ] && [ ! -e ${DEPENDENCY_BACKUP_DIR}/${TOOL_HOME} ] && [ ! -L ${DEPENDENCY_BACKUP_DIR}/${TOOL_HOME} ]; then
  mv -T -- "$stage/${TOOL_HOME}" ${DEPENDENCY_BACKUP_DIR}/${TOOL_HOME}
fi
rm -rf -- "$stage/${TOOL_HOME}"
if [ ! -d "$stage/${WORLD}" ]; then rm -rf -- "$stage"; fi
`;

const shellQuote = (value: string): string =>
  `'${value.replace(/'/gu, `'"'"'`)}'`;

const ADOPT_NODE_MODULES_SCRIPT = `set -u
root=$1
restored=$2
find "$restored" -type d -name node_modules -prune -printf '%P\\0' | while IFS= read -r -d '' rel; do
  target="$root/$rel"
  if [ -d "\${target%/*}" ] && [ ! -e "$target" ] && [ ! -L "$target" ]; then mv -T -- "$restored/$rel" "$target" || true; fi
done`;

export const dependencyAdoptionLines = (indexPath: string): string[] => [
  `restored=${DEPENDENCY_RESTORE_ROOT}/${WORLD}`,
  `adopt=${DEPENDENCY_BACKUP_DIR}/.stella-dependency-adopt`,
  'if [ -d "$restored" ] && [ ! -L "$restored" ]; then',
  'rm -rf -- "$adopt"',
  'mkdir -m 0700 -- "$adopt"',
  'mv -T -- "$restored" "$adopt/world"',
  'chown -R 42424:42424 -- "$adopt/world"',
  'chgrp 42424 -- "$adopt"',
  'chmod 0750 -- "$adopt"',
  `if ${IN_TOOL_TREE} /usr/bin/find "$root" -path "$root/drive" -prune -o -type d -name node_modules -prune -printf '%P\\0%T@\\0%m\\0' | jq -cRs 'split("\\u0000") as $f | {complete: false, entries: ([range(0; ($f | length) - 2; 3) | {key: $f[.], value: {kind: "dir", mode: ($f[. + 2] | explode | reduce .[] as $digit (0; . * 8 + $digit - 48)), size: 0, mtime: (($f[. + 1] | tonumber) * 1000 | floor)}}] | from_entries)}' >"${indexPath}.tmp" && mv -f -- "${indexPath}.tmp" "${indexPath}"; then`,
  `${IN_TOOL_TREE} /bin/bash -c ${shellQuote(ADOPT_NODE_MODULES_SCRIPT)} adopt-node-modules "$root" "$adopt/world" || true`,
  "fi",
  `${IN_TOOL_TREE} /bin/rm -rf -- "$adopt/world" || true`,
  "fi",
  `rm -rf -- "${indexPath}.tmp" ${DEPENDENCY_RESTORE_ROOT} "$adopt"`,
];

export type StoredDependencyBackup = {
  record: import("@cloudflare/sandbox").DirectoryBackupRecord;
  fingerprint: string;
  mark: number;
  bytes: number;
  takenAt: number;
};

export type DependencyProbe =
  | { state: "no_world" | "restore_pending"; now: number }
  | { state: "unchanged"; now: number; fingerprint: string }
  | {
      state: "changed";
      now: number;
      fingerprint: string;
      bytes: number;
      foreign: string[];
    };

export const parseDependencyProbe = (stdout: string): DependencyProbe | null => {
  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    const value = JSON.parse(line) as Partial<DependencyProbe> & {
      fingerprint?: unknown;
      bytes?: unknown;
      foreign?: unknown;
    };
    if (!value || typeof value !== "object" || !Number.isFinite(value.now)) {
      return null;
    }
    switch (value.state) {
      case "no_world":
      case "restore_pending":
        return { state: value.state, now: value.now! };
      case "unchanged":
        return typeof value.fingerprint === "string"
          ? { state: "unchanged", now: value.now!, fingerprint: value.fingerprint }
          : null;
      case "changed":
        return typeof value.fingerprint === "string" &&
          Number.isSafeInteger(value.bytes) &&
          Array.isArray(value.foreign) &&
          value.foreign.every((entry) => typeof entry === "string")
          ? {
              state: "changed",
              now: value.now!,
              fingerprint: value.fingerprint,
              bytes: Number(value.bytes),
              foreign: value.foreign as string[],
            }
          : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
};
