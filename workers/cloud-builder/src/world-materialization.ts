import { dependencyAdoptionLines } from "./sandbox-dependencies.js";
import { worldSyncMarkerPath } from "@stella/contracts/cloud-tool-home";
import { AS_TOOL_USER, IN_TOOL_TREE, WORLD_ROOT } from "./workspace.js";
import { DRIVE_VIEW_FS_TYPE } from "./sandbox-drive-view.js";
import { WORLD_DEFERRED_INDEX_NAME, WORLD_DEFERRED_LIST_PATH } from "./world/types.js";

/** The export asks for large files to be listed rather than included. */
const deferredExportUrl = (exportUrl: string): string => {
  const url = new URL(exportUrl);
  url.searchParams.set("defer", "r2");
  return url.toString();
};

/** `/internal/worlds/<world>/export` → `/internal/worlds/<world>/blob`. */
const blobBaseUrl = (exportUrl: string): string => {
  const url = new URL(exportUrl);
  url.search = "";
  url.pathname = url.pathname.replace(/\/export$/u, "/blob");
  return url.toString();
};
import { normalizeToolWorkspaceRootLines } from "./build-session/shared/keys.js";

const shellQuote = (value: string): string => {
  if (value.includes("\0")) throw new TypeError("Shell value contains NUL.");
  return `'${value.replace(/'/gu, `'"'"'`)}'`;
};

const legacyMarkerLines = [
  'legacy="$root/.stella/world-manifest"',
  'if [ -d "$root/.stella" ] && [ ! -L "$root/.stella" ] && [ -f "$legacy" ] && [ ! -L "$legacy" ] && { [ ! -f "$marker" ] || [ "$legacy" -nt "$marker" ]; }; then',
  `checked="$(stat -c '%u %h %i' -- "$legacy")"`,
  `legacy_marker="$(if [ "\${checked% *}" = "0 1" ] && exec 8<"$legacy" 2>/dev/null && [ "$(stat -L -c '%u %h %i' /proc/self/fd/8)" = "$checked" ]; then head -c 512 <&8; fi)"`,
  `if printf '%s' "$legacy_marker" | grep -Eqx '\\{"manifestId":"[A-Za-z0-9:_-]+","revision":[0-9]+\\}'; then`,
  `printf '%s\\n' "$legacy_marker" > "$marker.tmp"`,
  'mv -f -- "$marker.tmp" "$marker"',
  "fi",
  "fi",
];

/**
 * Fetches the files an export left out (`WORLD_DEFERRED_LIST_PATH`) straight from R2 through the Worker's blob route:
 * every file in 16 MiB ranges, 16 at a time, written in place. Runs as the tool user, so it can only write what the
 * archive it follows could. A parent that leads outside the workspace is refused.
 */
const DEFERRED_FETCHER = String.raw`
const fs = require("node:fs"), path = require("node:path");
const [root, listPath, base] = process.argv.slice(1);
const auth = process.env.STELLA_WORLD_AUTH;
// "-": the list arrives on stdin, opened by root for a list only root can read.
const files = JSON.parse(fs.readFileSync(listPath === "-" ? 0 : listPath, "utf8"));
const RANGE = 16 << 20, PARALLEL = 16;
const realRoot = fs.realpathSync(root);
const parents = new Map();
// A file is opened at its first range and closed after its last, so open files stay near PARALLEL however many there are.
const open = (file) => {
  if (file.fd !== undefined) return file.fd;
  const target = path.join(root, file.path);
  const realDir = fs.realpathSync(path.dirname(target));
  if (realDir !== realRoot && !realDir.startsWith(realRoot + "/")) throw new Error("A deferred file leads outside the workspace: " + file.path);
  if (!parents.has(realDir)) {
    const st = fs.statSync(realDir);
    parents.set(realDir, st);
    if (!(st.mode & 0o200)) fs.chmodSync(realDir, (st.mode & 0o7777) | 0o200);
  }
  file.fd = fs.openSync(path.join(realDir, path.basename(target)), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
  fs.ftruncateSync(file.fd, file.size);
  return file.fd;
};
const finish = (file) => {
  fs.fchmodSync(file.fd, file.mode & 0o7777);
  // 100 ns past the millisecond, so float rounding can't land the time just below it.
  const when = file.mtime / 1000 + 1e-7;
  fs.futimesSync(file.fd, when, when);
  fs.closeSync(file.fd);
};
const jobs = [];
for (const file of files) {
  file.left = Math.max(1, Math.ceil(file.size / RANGE));
  if (file.size === 0) jobs.push({ file, at: 0, end: -1 });
  for (let at = 0; at < file.size; at += RANGE) jobs.push({ file, at, end: Math.min(file.size, at + RANGE) - 1 });
}
const fetchRange = async (job) => {
  const fd = open(job.file);
  if (job.end < job.at) return;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(base + "/" + job.file.sha256, { headers: { authorization: "Bearer " + auth, range: "bytes=" + job.at + "-" + job.end } });
      const expected = "bytes " + job.at + "-" + job.end + "/" + job.file.size;
      if (response.status !== 206 || response.headers.get("content-range") !== expected) {
        throw new Error("HTTP " + response.status + " " + response.headers.get("content-range") + ", wanted " + expected);
      }
      let position = job.at;
      for await (const chunk of response.body) {
        if (position + chunk.byteLength > job.end + 1) throw new Error("range overran " + expected);
        let written = 0;
        while (written < chunk.byteLength) written += fs.writeSync(fd, chunk, written, chunk.byteLength - written, position + written);
        position += chunk.byteLength;
      }
      if (position !== job.end + 1) throw new Error("short range " + position + "/" + (job.end + 1));
      return;
    } catch (error) {
      if (attempt >= 4) throw new Error(job.file.path + ": " + error.message);
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
};
(async () => {
  const started = Date.now();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, jobs.length) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      await fetchRange(job);
      if (--job.file.left === 0) finish(job.file);
    }
  }));
  for (const [dir, st] of parents) {
    fs.chmodSync(dir, st.mode & 0o7777);
    fs.utimesSync(dir, st.atime, st.mtime);
  }
  console.log("stella-fetch files=" + files.length + " bytes=" + files.reduce((sum, file) => sum + file.size, 0) + " ms=" + (Date.now() - started));
})().catch((error) => { console.error("Stella could not fetch the workspace's large files: " + error.message); process.exit(1); });
`;

export const MATERIALIZE_TIMING_PREFIX = "stella-materialize-timing";

/** The restore's own timing line, as fields for a log event. */
export const materializeTiming = (stdout: string): Record<string, number> => {
  const line = stdout.split("\n").find((candidate) => candidate.startsWith(MATERIALIZE_TIMING_PREFIX)) ?? "";
  return Object.fromEntries(
    [...line.matchAll(/(\w+)=(\d+)/gu)].map((match) => [match[1]!, Number(match[2])]),
  );
};

export const worldMaterializationCommand = (args: {
  worldRoot: string;
  exportUrl: string;
  capability: string;
  /** The save the container sees beside the core; a marker left by another view materializes again. */
  view?: string;
  /**
   * Large files arrive after the restore returns, an open of one waiting until it is whole. Only for a capability that
   * outlives the download (a pi agent's 30-minute one); otherwise they all arrive before it returns.
   */
  background?: boolean;
}): string => {
  if (!args.worldRoot.startsWith("/")) {
    throw new TypeError("World materialization target must be exact.");
  }
  const marker = worldSyncMarkerPath(args.worldRoot);
  const parent = args.worldRoot.slice(0, args.worldRoot.lastIndexOf("/"));
  const index = `${parent}/.stella-world-index.json`;
  // A save the sandbox could not confirm (executor-cloud world-sync `pendingPush`); it belongs to the tree replaced here.
  const pendingPush = `${parent}/.stella-world-pending-push.json`;
  const restore = {
    seed: `${parent}/${WORLD_DEFERRED_INDEX_NAME}`,
    pid: `${parent}/.world-restore.pid`,
    ready: `${parent}/.world-restore.ready`,
    log: `${parent}/.world-restore.log`,
    pending: `${parent}/.world-restore.pending`,
    failed: `${parent}/.world-restore.failed`,
  };
  const restorerAlive = `{ old="$(cat ${shellQuote(restore.pid)} 2>/dev/null || true)"; [ -n "$old" ] && tr '\\0' ' ' </proc/"$old"/cmdline 2>/dev/null | grep -q '^/usr/local/bin/stella-saves-fs restore '; }`;
  const normalizeLines = normalizeToolWorkspaceRootLines(args.worldRoot);
  return [
    "set -euo pipefail",
    "umask 077",
    "cd /",
    "exec 9>/workspace/.world-materialize.lock",
    "/usr/bin/flock --exclusive 9",
    `root=${shellQuote(args.worldRoot)}`,
    `marker=${shellQuote(marker)}`,
    ...legacyMarkerLines,
    // A background restore that failed, or died before its files were whole, restores again.
    `if [ -f ${shellQuote(restore.failed)} ] || { [ -f ${shellQuote(restore.pending)} ] && ! ${restorerAlive}; }; then rm -f -- "$marker"; fi`,
    args.view === undefined
      ? 'if [ ! -f "$marker" ]; then'
      : `if [ ! -f "$marker" ] || ! grep -qF ${shellQuote(`"view":${JSON.stringify(args.view)}`)} "$marker"; then`,
    ...normalizeLines,
    "t0=$(date +%s%3N)",
    // The old view's marker goes first, so a restore that fails partway never passes for the old view later.
    'rm -f -- "$marker"',
    "headers=/workspace/.world-export-headers",
    "trap 'rm -f -- \"$headers\"' EXIT",
    // The whole-Drive view (sandbox-drive-view.ts) is the user's Drive, not the world: emptying the world never reaches it.
    `in_world_root() { if grep -qs " $root/drive ${DRIVE_VIEW_FS_TYPE} " /proc/mounts; then ${IN_TOOL_TREE} /usr/bin/find "$root" -mindepth 1 -maxdepth 1 ! -path "$root/drive" -exec "$@" -- {} +; else ${IN_TOOL_TREE} /usr/bin/find "$root" -mindepth 1 -maxdepth 1 -exec "$@" -- {} +; fi; }`,
    "in_world_root rm -rf || { in_world_root chmod -R u+rwX && in_world_root rm -rf; }",
    // A restore still fetching the tree just deleted stops now, refusing what it holds: with the tree gone first, no
    // path reaches its files once its holds end. Its pid file is root's; the check is its name.
    `if ${restorerAlive}; then kill "$old" 2>/dev/null || true; fi`,
    `rm -f -- ${shellQuote(restore.pid)} ${shellQuote(restore.ready)} ${shellQuote(restore.seed)} ${shellQuote(restore.pending)} ${shellQuote(restore.failed)}`,
    `rm -f -- ${shellQuote(index)} ${shellQuote(pendingPush)}`,
    "t_wipe=$(date +%s%3N)",
    // A workspace that cannot reach Stella (a network outage in the container, a deploy) fails each try fast and
    // tries again here, about 8 minutes in all, instead of one 3.5-minute connect wait per restore attempt. Nothing
    // of a failed try is kept: the tree is emptied before the next.
    `fetch_tree() { curl --fail --silent --show-error --connect-timeout 10 --speed-limit 1024 --speed-time 60 --dump-header "$headers" -H ${shellQuote(`Authorization: Bearer ${args.capability}`)} ${shellQuote(deferredExportUrl(args.exportUrl))} | ${IN_TOOL_TREE} /usr/bin/tar -x -f - -C "$root" --no-same-owner --preserve-permissions; codes=("\${PIPESTATUS[@]}"); [ "\${codes[0]}" = 0 ] && [ "\${codes[1]}" = 0 ]; }`,
    // Retried: no connection, timeouts, a stalled or cut transfer, and a server or gateway error. Anything else (a
    // refused capability, a bad archive) fails at once.
    `transient() { case "\${codes[0]}" in 5|6|7|16|18|28|35|52|55|56|92) return 0;; 22) grep -qE '^HTTP/[0-9.]+ (5[0-9][0-9]|429|408)' "$headers";; *) return 1;; esac; }`,
    "tries=0",
    // About 8 minutes in all, by the clock, so the restore always ends inside its command's own time limit.
    "fetch_deadline=$(( $(date +%s) + 480 ))",
    "until fetch_tree; do",
    "tries=$((tries + 1))",
    'if [ "$(date +%s)" -ge "$fetch_deadline" ] || ! transient; then exit 1; fi',
    'echo "The workspace download failed (try $tries); trying again." >&2',
    'pause=$((1 << (tries < 5 ? tries : 5))); [ "$pause" -gt 30 ] && pause=30; sleep "$pause"',
    "in_world_root rm -rf || { in_world_root chmod -R u+rwX && in_world_root rm -rf; }",
    "done",
    "t_tar=$(date +%s%3N)",
    // Large files come after the archive, straight from R2.
    `deferred=/workspace/.world-deferred.json`,
    // The export always ends with the list (empty when nothing was left out); without it the restore isn't whole.
    `if [ ! -f "$root/${WORLD_DEFERRED_LIST_PATH}" ] || [ -L "$root/${WORLD_DEFERRED_LIST_PATH}" ]; then`,
    `{ echo "The world export ended without its list of large files."; } >&2; exit 1`,
    "fi",
    // One private copy, read by both the save seed and the restore: the extracted list belongs to the tool user.
    `cat -- "$root/${WORLD_DEFERRED_LIST_PATH}" > "$deferred"`,
    `rm -f -- "$root/${WORLD_DEFERRED_LIST_PATH}"`,
    `if [ "$(head -c 2 "$deferred")" != "[]" ]; then`,
    // Their sums, sizes and times seed the first save scan, so it never opens (and waits on) one still arriving.
    `jq -c 'map({key: .path, value: {kind: "file", mode: (.mode % 4096), size: .size, mtime: .mtime, sha256: .sha256}}) | from_entries' "$deferred" > ${shellQuote(`${restore.seed}.tmp`)}`,
    `mv -f -- ${shellQuote(`${restore.seed}.tmp`)} ${shellQuote(restore.seed)}`,
    // In the background: the files exist at once with their final size, mode and time, and an open of one waits only
    // until that file is whole (see saves-fs/restore.go). An image without it fetches them all first, here.
    "if /usr/local/bin/stella-saves-fs -restore-probe </dev/null >/dev/null 2>&1; then",
    ...(args.background
      ? [
          `touch ${shellQuote(restore.pending)}`,
          `/usr/bin/env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin STELLA_WORLD_AUTH=${shellQuote(args.capability)} setsid /usr/local/bin/stella-saves-fs restore --root "$root" --list "$deferred" --base ${shellQuote(blobBaseUrl(args.exportUrl))} --ready ${shellQuote(restore.ready)} --pending ${shellQuote(restore.pending)} --failed ${shellQuote(restore.failed)} </dev/null >>${shellQuote(restore.log)} 2>&1 8<&- 9>&- &`,
          `restorer=$!`,
          `echo "$restorer" > ${shellQuote(restore.pid)}`,
          `until [ -f ${shellQuote(restore.ready)} ]; do`,
          `if ! kill -0 "$restorer" 2>/dev/null; then { echo "Stella could not restore the workspace's large files:"; tail -c 1500 ${shellQuote(restore.log)}; } >&2; exit 1; fi`,
          "sleep 0.02",
          "done",
          `echo "stella-fetch $(cat ${shellQuote(restore.ready)}) background=1"`,
        ]
      : [
          `/usr/bin/env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin STELLA_WORLD_AUTH=${shellQuote(args.capability)} /usr/local/bin/stella-saves-fs restore --eager --root "$root" --list "$deferred" --base ${shellQuote(blobBaseUrl(args.exportUrl))} --ready ${shellQuote(restore.ready)} </dev/null 2>>${shellQuote(restore.log)} 8<&- 9>&- || { { echo "Stella could not restore the workspace's large files:"; tail -c 1500 ${shellQuote(restore.log)}; } >&2; exit 1; }`,
          `echo "stella-fetch $(cat ${shellQuote(restore.ready)})"`,
        ]),
    "else",
    `/usr/bin/env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/workspace/.stella-tool-home LANG=C.UTF-8 NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt STELLA_WORLD_AUTH=${shellQuote(args.capability)} ${AS_TOOL_USER} /usr/local/bin/node -e ${shellQuote(DEFERRED_FETCHER)} "$root" - ${shellQuote(blobBaseUrl(args.exportUrl))} < "$deferred"`,
    "fi",
    "fi",
    `rm -f -- "$deferred"`,
    "t_fetch=$(date +%s%3N)",
    `manifest="$(tr -d '\\r' <"$headers" | awk 'tolower($0) ~ /^x-stella-world-manifest:/ { sub(/^[^:]*: */, ""); print }' | tail -1)"`,
    'case "$manifest" in ""|*[!A-Za-z0-9:_-]*) { echo "The world export named no manifest."; } >&2; exit 1;; esac',
    `revision="$(tr -d '\\r' <"$headers" | awk -F': *' 'tolower($1) == "x-stella-world-revision" { print $2 }' | tail -1)"`,
    'case "$revision" in ""|*[!0-9]*) { echo "The world export named no revision. Its response headers:"; cut -d: -f1 "$headers"; } >&2; exit 1;; esac',
    args.view === undefined
      ? `printf '{"manifestId":"%s","revision":%s}\\n' "$manifest" "$revision" > "$marker.tmp"`
      : `printf '{"manifestId":"%s","revision":%s,"view":"%s"}\\n' "$manifest" "$revision" ${shellQuote(args.view)} > "$marker.tmp"`,
    'mv -f -- "$marker.tmp" "$marker"',
    ...(args.worldRoot === WORLD_ROOT ? dependencyAdoptionLines(index) : []),
    // One line the caller logs: where a restore's time went.
    `echo "${MATERIALIZE_TIMING_PREFIX} wipeMs=$((t_wipe-t0)) tarMs=$((t_tar-t_wipe)) fetchMs=$((t_fetch-t_tar)) depsMs=$(($(date +%s%3N)-t_fetch))"`,
    "fi",
    ...normalizeLines,
  ].join("\n");
};

export const worldMaterializationFailure = (result: { stderr: string; exitCode?: number }): string => {
  const detail = result.stderr.trim().split("\n").at(-1)?.trim().slice(0, 300) ?? "";
  if (/no space left on device/iu.test(result.stderr)) {
    return "Stella could not bring this world into the agent's workspace: the workspace's disk is full. Remove large files from the world.";
  }
  return `Stella could not bring this world into the agent's workspace${detail ? `: ${detail}` : ` (exit ${result.exitCode ?? "unknown"})`}.`;
};
