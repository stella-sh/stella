import type { ExecutionSession } from "./sandbox-client.js";
import { Effect, Fiber } from "effect";
import {
  forkAbortTimer,
  runToolEffect,
  toolsRuntime,
} from "@stella/runtime/kernel/tools/effect-runtime.js";
import {
  CLOUD_NATIVE_STATE_ANCHOR,
  cloudNativeStateRoot,
} from "@stella/contracts/cloud-native-state";
import {
  TURN_STATE_CHUNKED_OBJECT_FORMAT,
  TURN_STATE_MAX_ARCHIVE_BYTES,
  TURN_STATE_MAX_REFERENCED_KEYS,
  TURN_STATE_OBJECT_FORMAT,
  TURN_STATE_OBJECT_PREFIX,
  TURN_STATE_SCHEMA_VERSION,
  type TurnStateArchive,
  type TurnStateObjectFormat,
  type TurnStateObjectKind,
} from "./turn-state-registry.js";

export { TURN_STATE_MAX_ARCHIVE_BYTES };

export type TurnStateArchiveTarget = { kind: "native"; threadHash: string };

export type TurnStateArchiveSession = Pick<
  ExecutionSession,
  "exec" | "readFile" | "writeFile"
>;

export type UploadTurnStateArchiveResult = {
  archive: TurnStateArchive;
  replayed: boolean;
  stats?: {
    totalBytes: number;
    reusedBytes: number;
    newBytes: number;
    uploadBytes: number;
    referencedObjects: number;
  };
};

const ARCHIVE_HOST_ROOT = "/home/stella-host-state";
const ARCHIVE_SCRATCH_ROOT = `${ARCHIVE_HOST_ROOT}/turn-state-archive`;
const ARCHIVE_STREAM_TIMEOUT_MS = 15 * 60 * 1_000;
const ARCHIVE_STREAM_CANCEL_GRACE_MS = 1_000;
const ARCHIVE_CLAIM_STALE_MINUTES = 20;
const ARCHIVE_OWNED_LOCK_WAIT_SECONDS = 30;
export const TURN_STATE_ARCHIVE_CONTENT_TYPE =
  "application/vnd.squashfs" as const;
export const TURN_STATE_CHUNKED_CONTENT_TYPE =
  "application/vnd.stella.turn-state-chunked-v1" as const;

export const TURN_STATE_ARCHIVE_FORMATS = [
  TURN_STATE_OBJECT_FORMAT,
  TURN_STATE_CHUNKED_OBJECT_FORMAT,
] as const;

export const DEFAULT_TURN_STATE_ARCHIVE_FORMAT: TurnStateObjectFormat =
  TURN_STATE_OBJECT_FORMAT;

export const isTurnStateArchiveFormat = (
  value: unknown,
): value is TurnStateObjectFormat =>
  typeof value === "string" &&
  (TURN_STATE_ARCHIVE_FORMATS as readonly string[]).includes(value.trim());

export const resolveTurnStateArchiveFormat = (
  env?: { TURN_STATE_ARCHIVE_FORMAT?: string } | undefined,
): TurnStateObjectFormat => {
  const raw = env?.TURN_STATE_ARCHIVE_FORMAT?.trim();
  if (raw === TURN_STATE_CHUNKED_OBJECT_FORMAT) {
    return TURN_STATE_CHUNKED_OBJECT_FORMAT;
  }
  return DEFAULT_TURN_STATE_ARCHIVE_FORMAT;
};

export const turnStateArchiveContentType = (
  format: TurnStateObjectFormat,
): string =>
  format === TURN_STATE_CHUNKED_OBJECT_FORMAT
    ? TURN_STATE_CHUNKED_CONTENT_TYPE
    : TURN_STATE_ARCHIVE_CONTENT_TYPE;

const CHUNKED_MANIFEST_SUFFIX_PROBE_BYTES = 131_072;
const CHUNKED_MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
export const CHUNKED_MAX_WRITE_MANIFEST_BYTES = 16 * 1024 * 1024;
export const CHUNKED_MAX_RECONSTRUCTED_BYTES = 512 * 1024 * 1024;
const CHUNKED_MAX_EXTERNAL_OBJECTS = 8;
const CHUNKED_RANGE_COALESCE_GAP_BYTES = 16 * 1024;
const CHUNKED_MAX_COALESCED_RANGE_BYTES = 4 * 1024 * 1024;
const CHUNKED_TRAILER_MAGIC = "STCK1END";
const CHUNKED_HEADER_MAGIC = "STCK1\0\0\0";
const RESTORE_BUNDLE_MAGIC = "STRP1\0\0\0";

type ChunkedManifestChunk = {
  sha256: string;
  size: number;
  obj: number;
  offset: number;
  csize: number;
};

type ChunkedManifestEntry =
  | { path: string; type: "dir"; mode: number; uid: number; gid: number }
  | {
      path: string;
      type: "symlink";
      mode: number;
      uid: number;
      gid: number;
      target: string;
    }
  | {
      path: string;
      type: "file";
      mode: number;
      uid: number;
      gid: number;
      size: number;
      sha256: string;
      chunks: ChunkedManifestChunk[];
    };

type ChunkedManifest = {
  version: 1;
  codec: "zstd" | "gzip";
  treeDigest: string;
  totalBytes: number;
  objects: string[];
  objectSizes: number[];
  entries: ChunkedManifestEntry[];
};
const HEX_SHA256 = /^[0-9a-f]{64}$/u;
const ARCHIVE_KEY = new RegExp(
  `^${TURN_STATE_OBJECT_PREFIX.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/` +
    "([0-9a-f]{64})/([0-9a-f]{64})/[0-9a-f]{64}/[0-9a-f]{64}/" +
    "[1-9][0-9]*-([0-9a-f]{64})/(native)\\.sqsh$",
  "u",
);

type ArchiveKeyParts = {
  ownerHash: string;
  workspaceHash: string;
  operationId: string;
  pairAddress: string;
  kind: TurnStateObjectKind;
};

const targetSource = (target: TurnStateArchiveTarget): string =>
  cloudNativeStateRoot(target.threadHash);

const targetParent = (_target: TurnStateArchiveTarget): string =>
  CLOUD_NATIVE_STATE_ANCHOR;

const targetOwnerMode = (_target: TurnStateArchiveTarget): string => "0:0:700";

const targetPathSlug = (target: TurnStateArchiveTarget): string => {
  cloudNativeStateRoot(target.threadHash);
  return `native-${target.threadHash}`;
};

const newScratchId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

const scratchPaths = (target: TurnStateArchiveTarget, scratchId: string) => {
  if (!HEX_SHA256.test(scratchId)) {
    throw new Error("Turn state archive scratch id is invalid.");
  }
  const slug = targetPathSlug(target);
  const parent = targetParent(target);
  return {
    archivePath: `${ARCHIVE_SCRATCH_ROOT}/${slug}-${scratchId}.sqsh`,
    baseIndexPath: `${ARCHIVE_SCRATCH_ROOT}/${slug}-${scratchId}.base.json`,
    restorePath: `${parent}/.stella-turn-state-restore-${slug}-${scratchId}`,
    priorPath: `${parent}/.stella-turn-state-prior-${slug}`,
    failedPath: `${parent}/.stella-turn-state-retired-${slug}`,
  } as const;
};

const runCommand = async (
  session: TurnStateArchiveSession,
  command: string,
  label: string,
): Promise<string> => {
  const result = await session.exec(command, {
    timeout: 15 * 60 * 1_000,
  });
  if (!result.success) {
    throw new Error(`${label} failed.`);
  }
  return result.stdout;
};

const prepareArchiveLockCommand = (target: TurnStateArchiveTarget): string => {
  const lockPath = targetLockPath(target);
  return [
    "set -eu",
    "umask 077",
    `test -d ${ARCHIVE_HOST_ROOT}`,
    `test ! -L ${ARCHIVE_HOST_ROOT}`,
    `test "$(/usr/bin/readlink -f -- ${ARCHIVE_HOST_ROOT})" = ${ARCHIVE_HOST_ROOT}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${ARCHIVE_HOST_ROOT})" = 0:0:700`,
    `if [ ! -e ${ARCHIVE_SCRATCH_ROOT} ] && [ ! -L ${ARCHIVE_SCRATCH_ROOT} ]; then /usr/bin/install -d -o root -g root -m 0700 ${ARCHIVE_SCRATCH_ROOT}; fi`,
    `test -d ${ARCHIVE_SCRATCH_ROOT}`,
    `test ! -L ${ARCHIVE_SCRATCH_ROOT}`,
    `test "$(/usr/bin/readlink -f -- ${ARCHIVE_SCRATCH_ROOT})" = ${ARCHIVE_SCRATCH_ROOT}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${ARCHIVE_SCRATCH_ROOT})" = 0:0:700`,
    'test "$(/usr/bin/readlink -f -- /usr/bin/flock)" = /usr/bin/flock',
    "test \"$(/usr/bin/stat -c '%u:%g:%a:%h' -- /usr/bin/flock)\" = 0:0:755:1",
    // noclobber makes first creation an O_EXCL-style race: a second claimant
    // tolerates EEXIST and validates the same inode instead of replacing the
    // inode on which the first process already holds flock(2).
    `if [ ! -e ${lockPath} ] && [ ! -L ${lockPath} ]; then (umask 077; set -C; : > ${lockPath}) 2>/dev/null || true; fi`,
    `test -f ${lockPath}`,
    `test ! -L ${lockPath}`,
    `test "$(/usr/bin/readlink -f -- ${lockPath})" = ${lockPath}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a:%h' -- ${lockPath})" = 0:0:600:1`,
  ].join("\n");
};

const targetLockPath = (target: TurnStateArchiveTarget): string =>
  `${ARCHIVE_SCRATCH_ROOT}/lock-${targetPathSlug(target)}`;

const targetClaimPath = (target: TurnStateArchiveTarget): string =>
  `${ARCHIVE_SCRATCH_ROOT}/claim-${targetPathSlug(target)}`;

const sweepTargetScratchCommand = (target: TurnStateArchiveTarget): string => {
  const slug = targetPathSlug(target);
  return [
    `/usr/bin/find ${ARCHIVE_SCRATCH_ROOT} -xdev -mindepth 1 -maxdepth 1 \\( -name '${slug}-*.sqsh' -o -name '${slug}-*.base.json' \\) -exec /usr/bin/rm -f -- {} +`,
    `/usr/bin/find ${targetParent(target)} -xdev -mindepth 1 -maxdepth 1 -name '.stella-turn-state-restore-${slug}-*' -exec /usr/bin/rm -rf -- {} +`,
  ].join("\n");
};

const claimTargetScratchCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  if (!HEX_SHA256.test(scratchId)) {
    throw new Error("Turn state archive scratch id is invalid.");
  }
  const claimPath = targetClaimPath(target);
  const parent = targetParent(target);
  const parentOwnerMode = "0:0:700";
  return [
    `test -d ${parent}`,
    `test ! -L ${parent}`,
    `test "$(/usr/bin/readlink -f -- ${parent})" = ${parent}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${parent})" = ${parentOwnerMode}`,
    `if [ -e ${claimPath} ] || [ -L ${claimPath} ]; then`,
    `  test -f ${claimPath}`,
    `  test ! -L ${claimPath}`,
    `  test "$(/usr/bin/readlink -f -- ${claimPath})" = ${claimPath}`,
    `  test "$(/usr/bin/stat -c '%u:%g:%a:%h' -- ${claimPath})" = 0:0:600:1`,
    `  /usr/bin/find ${claimPath} -maxdepth 0 -mmin +${ARCHIVE_CLAIM_STALE_MINUTES} -print -quit | /usr/bin/grep -q .`,
    `  /usr/bin/rm -f -- ${claimPath}`,
    "fi",
    sweepTargetScratchCommand(target),
    `printf '%s\\n' ${scratchId} > ${claimPath}`,
    `/usr/bin/chmod 0600 -- ${claimPath}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a:%h' -- ${claimPath})" = 0:0:600:1`,
  ].join("\n");
};

const heartbeatTargetScratchCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  if (!HEX_SHA256.test(scratchId)) {
    throw new Error("Turn state archive scratch id is invalid.");
  }
  const claimPath = targetClaimPath(target);
  return [
    `test -f ${claimPath}`,
    `test ! -L ${claimPath}`,
    `test "$(/usr/bin/readlink -f -- ${claimPath})" = ${claimPath}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a:%h' -- ${claimPath})" = 0:0:600:1`,
    `test "$(/usr/bin/cat -- ${claimPath})" = ${scratchId}`,
    `/usr/bin/touch -- ${claimPath}`,
  ].join("\n");
};

const lockedTargetCommand = (
  target: TurnStateArchiveTarget,
  command: string,
  waitSeconds = 0,
): string =>
  [
    prepareArchiveLockCommand(target),
    `exec 9<>${targetLockPath(target)}`,
    waitSeconds > 0
      ? `/usr/bin/flock --exclusive --wait ${waitSeconds} 9`
      : "/usr/bin/flock --exclusive --nonblock 9",
    command,
  ].join("\n");

const runLockedCommand = async (
  session: TurnStateArchiveSession,
  target: TurnStateArchiveTarget,
  command: string,
  label: string,
  waitSeconds = 0,
): Promise<string> =>
  await runCommand(
    session,
    lockedTargetCommand(target, command, waitSeconds),
    label,
  );

const runOwnedLockedCommand = async (
  session: TurnStateArchiveSession,
  target: TurnStateArchiveTarget,
  command: string,
  label: string,
): Promise<string> =>
  await runLockedCommand(
    session,
    target,
    command,
    label,
    ARCHIVE_OWNED_LOCK_WAIT_SECONDS,
  );

const boundedArchivePipe = (
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
): {
  completed: Promise<void>;
  failed: Promise<never>;
  deadline: Promise<never>;
  cancel: () => void;
  finish: () => void;
} => {
  let completed: Promise<void> | undefined;
  const pipeFiber = toolsRuntime.runFork(
    Effect.tryPromise({
      try: (signal) => {
        completed = source.pipeTo(destination, { signal });
        return completed;
      },
      catch: (error) => error,
    }),
  );
  if (!completed) {
    throw new Error("Turn state archive stream did not start.");
  }
  const interruptPipe = () => {
    toolsRuntime.runFork(Fiber.interrupt(pipeFiber));
  };
  const cancelAbortTimeout = forkAbortTimer(
    ARCHIVE_STREAM_TIMEOUT_MS,
    interruptPipe,
  );
  let rejectDeadline!: (reason: Error) => void;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  const cancelHardTimeout = forkAbortTimer(
    ARCHIVE_STREAM_TIMEOUT_MS + ARCHIVE_STREAM_CANCEL_GRACE_MS,
    () =>
      rejectDeadline(
        new Error("Turn state archive stream did not settle after timeout."),
      ),
  );
  const failed = completed.then<never>(
    () => new Promise<never>(() => undefined),
    (error: unknown) => Promise.reject(error),
  );
  void completed.catch(() => undefined);
  void failed.catch(() => undefined);
  void deadline.catch(() => undefined);
  return {
    completed,
    failed,
    deadline,
    cancel: interruptPipe,
    finish: () => {
      cancelAbortTimeout();
      cancelHardTimeout();
    },
  };
};

const settleWithinArchiveCancelGrace = async (
  work: PromiseLike<unknown>,
): Promise<void> => {
  await Promise.race([
    Promise.resolve(work).then(
      () => undefined,
      () => undefined,
    ),
    runToolEffect(Effect.sleep(ARCHIVE_STREAM_CANCEL_GRACE_MS)),
  ]);
};

const cancelReadableStream = async (
  stream: ReadableStream | undefined,
): Promise<void> => {
  if (!stream || typeof stream.cancel !== "function") return;
  let cancellation: Promise<void>;
  try {
    cancellation = stream.cancel();
  } catch {
    return;
  }
  void cancellation.catch(() => undefined);
  await settleWithinArchiveCancelGrace(cancellation);
};

const cancelBoundedArchivePipe = async (
  fixed: FixedLengthStream,
  transfer: ReturnType<typeof boundedArchivePipe>,
): Promise<void> => {
  transfer.cancel();
  const cancelReadable = fixed.readable.cancel();
  void cancelReadable.catch(() => undefined);
  await settleWithinArchiveCancelGrace(
    Promise.allSettled([cancelReadable, transfer.completed]),
  );
  transfer.finish();
};

const recoverPriorCommand = (
  target: TurnStateArchiveTarget,
  priorPath: string,
  failedPath: string,
): string => {
  const source = targetSource(target);
  return [
    `if [ -e ${priorPath} ] || [ -L ${priorPath} ]; then`,
    `  test -d ${priorPath}`,
    `  test ! -L ${priorPath}`,
    `  test "$(/usr/bin/readlink -f -- ${priorPath})" = ${priorPath}`,
    `  test "$(/usr/bin/stat -c '%u:%g:%a' -- ${priorPath})" = ${targetOwnerMode(target)}`,
    `  if [ -e ${failedPath} ] || [ -L ${failedPath} ]; then /usr/bin/rm -rf -- ${failedPath}; fi`,
    `  if [ -e ${source} ] || [ -L ${source} ]; then /usr/bin/mv -- ${source} ${failedPath}; fi`,
    `  /usr/bin/mv -- ${priorPath} ${source}`,
    `  test -d ${source}`,
    `  test ! -L ${source}`,
    `  test "$(/usr/bin/readlink -f -- ${source})" = ${source}`,
    `  test "$(/usr/bin/stat -c '%u:%g:%a' -- ${source})" = ${targetOwnerMode(target)}`,
    `  if [ -e ${failedPath} ] || [ -L ${failedPath} ]; then /usr/bin/rm -rf -- ${failedPath}; fi`,
    `elif [ -e ${failedPath} ] || [ -L ${failedPath} ]; then`,
    `  test -d ${source}`,
    `  test ! -L ${source}`,
    `  test "$(/usr/bin/readlink -f -- ${source})" = ${source}`,
    `  test "$(/usr/bin/stat -c '%u:%g:%a' -- ${source})" = ${targetOwnerMode(target)}`,
    `  /usr/bin/rm -rf -- ${failedPath}`,
    "fi",
  ].join("\n");
};

const prepareScratchCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  const { archivePath, baseIndexPath, restorePath } = scratchPaths(
    target,
    scratchId,
  );
  const parent = targetParent(target);
  const parentOwnerMode = "0:0:700";
  return [
    "set -eu",
    "umask 077",
    `test -d ${ARCHIVE_HOST_ROOT}`,
    `test ! -L ${ARCHIVE_HOST_ROOT}`,
    `test "$(/usr/bin/readlink -f -- ${ARCHIVE_HOST_ROOT})" = ${ARCHIVE_HOST_ROOT}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${ARCHIVE_HOST_ROOT})" = 0:0:700`,
    `if [ ! -e ${ARCHIVE_SCRATCH_ROOT} ] && [ ! -L ${ARCHIVE_SCRATCH_ROOT} ]; then /usr/bin/install -d -o root -g root -m 0700 ${ARCHIVE_SCRATCH_ROOT}; fi`,
    `test -d ${ARCHIVE_SCRATCH_ROOT}`,
    `test ! -L ${ARCHIVE_SCRATCH_ROOT}`,
    `test "$(/usr/bin/readlink -f -- ${ARCHIVE_SCRATCH_ROOT})" = ${ARCHIVE_SCRATCH_ROOT}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${ARCHIVE_SCRATCH_ROOT})" = 0:0:700`,
    `test -d ${parent}`,
    `test ! -L ${parent}`,
    `test "$(/usr/bin/readlink -f -- ${parent})" = ${parent}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${parent})" = ${parentOwnerMode}`,
    `/usr/bin/rm -f -- ${archivePath} ${baseIndexPath}`,
    `if [ -e ${restorePath} ] || [ -L ${restorePath} ]; then test ! -L ${restorePath}; test "$(/usr/bin/readlink -f -- ${restorePath})" = ${restorePath}; /usr/bin/rm -rf -- ${restorePath}; fi`,
  ].join("\n");
};

const cleanupScratchCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  const { archivePath, baseIndexPath, restorePath } = scratchPaths(
    target,
    scratchId,
  );
  const claimPath = targetClaimPath(target);
  const parent = targetParent(target);
  const parentOwnerMode = "0:0:700";
  return [
    "set -eu",
    `test -d ${ARCHIVE_SCRATCH_ROOT}`,
    `test ! -L ${ARCHIVE_SCRATCH_ROOT}`,
    `test "$(/usr/bin/readlink -f -- ${ARCHIVE_SCRATCH_ROOT})" = ${ARCHIVE_SCRATCH_ROOT}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${ARCHIVE_SCRATCH_ROOT})" = 0:0:700`,
    `test -d ${parent}`,
    `test ! -L ${parent}`,
    `test "$(/usr/bin/readlink -f -- ${parent})" = ${parent}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${parent})" = ${parentOwnerMode}`,
    `/usr/bin/rm -f -- ${archivePath} ${baseIndexPath}`,
    `if [ -e ${restorePath} ] || [ -L ${restorePath} ]; then test ! -L ${restorePath}; test "$(/usr/bin/readlink -f -- ${restorePath})" = ${restorePath}; /usr/bin/rm -rf -- ${restorePath}; fi`,
    `if [ -e ${claimPath} ] || [ -L ${claimPath} ]; then`,
    `  test -f ${claimPath}`,
    `  test ! -L ${claimPath}`,
    `  test "$(/usr/bin/readlink -f -- ${claimPath})" = ${claimPath}`,
    `  test "$(/usr/bin/stat -c '%u:%g:%a:%h' -- ${claimPath})" = 0:0:600:1`,
    `  if [ "$(/usr/bin/cat -- ${claimPath})" = ${scratchId} ]; then /usr/bin/rm -f -- ${claimPath}; fi`,
    "fi",
  ].join("\n");
};

const buildArchiveCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  const source = targetSource(target);
  const { archivePath, priorPath, failedPath } = scratchPaths(
    target,
    scratchId,
  );
  return [
    "set -eu",
    "umask 077",
    recoverPriorCommand(target, priorPath, failedPath),
    `test -d ${source}`,
    `test ! -L ${source}`,
    `test "$(/usr/bin/readlink -f -- ${source})" = ${source}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${source})" = ${targetOwnerMode(target)}`,
    `/usr/bin/mksquashfs ${source} ${archivePath} -noappend -comp zstd -no-progress -no-xattrs -reproducible -mkfs-time 0 >/dev/null`,
    `test -f ${archivePath}`,
    `test ! -L ${archivePath}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a:%h' -- ${archivePath})" = 0:0:600:1`,
    `archive_size="$(/usr/bin/stat -c '%s' -- ${archivePath})"`,
    `archive_digest="$(/usr/bin/sha256sum -- ${archivePath} | /usr/bin/cut -d ' ' -f 1)"`,
    `printf 'STELLA_ARCHIVE_SIZE=%s\\nSTELLA_ARCHIVE_SHA256=%s\\n' "$archive_size" "$archive_digest"`,
  ].join("\n");
};

const currentTargetDigestCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  const source = targetSource(target);
  const { archivePath, priorPath, failedPath } = scratchPaths(
    target,
    scratchId,
  );
  return [
    "set -eu",
    "umask 077",
    `if [ -d ${source} ] && [ ! -L ${source} ] && [ "$(/usr/bin/readlink -f -- ${source})" = ${source} ] && [ "$(/usr/bin/stat -c '%u:%g:%a' -- ${source})" = ${targetOwnerMode(target)} ] && [ ! -e ${priorPath} ] && [ ! -L ${priorPath} ] && [ ! -e ${failedPath} ] && [ ! -L ${failedPath} ]; then`,
    `  /usr/bin/mksquashfs ${source} ${archivePath} -noappend -comp zstd -no-progress -no-xattrs -reproducible -mkfs-time 0 >/dev/null`,
    `  archive_size="$(/usr/bin/stat -c '%s' -- ${archivePath})"`,
    `  archive_digest="$(/usr/bin/sha256sum -- ${archivePath} | /usr/bin/cut -d ' ' -f 1)"`,
    `  /usr/bin/rm -f -- ${archivePath}`,
    `  printf 'STELLA_ARCHIVE_SIZE=%s\nSTELLA_ARCHIVE_SHA256=%s\n' "$archive_size" "$archive_digest"`,
    "else",
    "  printf 'STELLA_ARCHIVE_ABSENT=1\n'",
    "fi",
  ].join("\n");
};

const verifyDownloadedArchiveCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  const { archivePath } = scratchPaths(target, scratchId);
  return [
    "set -eu",
    `test -f ${archivePath}`,
    `test ! -L ${archivePath}`,
    `test "$(/usr/bin/stat -c '%u:%g:%h' -- ${archivePath})" = 0:0:1`,
    `/usr/bin/chmod 0600 -- ${archivePath}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a:%h' -- ${archivePath})" = 0:0:600:1`,
    `archive_size="$(/usr/bin/stat -c '%s' -- ${archivePath})"`,
    `archive_digest="$(/usr/bin/sha256sum -- ${archivePath} | /usr/bin/cut -d ' ' -f 1)"`,
    `printf 'STELLA_ARCHIVE_SIZE=%s\\nSTELLA_ARCHIVE_SHA256=%s\\n' "$archive_size" "$archive_digest"`,
  ].join("\n");
};

const extractArchiveCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  const parent = targetParent(target);
  const { archivePath, restorePath } = scratchPaths(target, scratchId);
  const parentOwnerMode = "0:0:700";
  return [
    "set -eu",
    "umask 077",
    `test -d ${parent}`,
    `test ! -L ${parent}`,
    `test "$(/usr/bin/readlink -f -- ${parent})" = ${parent}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${parent})" = ${parentOwnerMode}`,
    `test ! -e ${restorePath}`,
    `test ! -L ${restorePath}`,
    `/usr/bin/unsquashfs -no-progress -no-xattrs -d ${restorePath} ${archivePath} >/dev/null`,
    `test -d ${restorePath}`,
    `test ! -L ${restorePath}`,
    `test "$(/usr/bin/readlink -f -- ${restorePath})" = ${restorePath}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${restorePath})" = ${targetOwnerMode(target)}`,
  ].join("\n");
};

const swapRestoredTargetCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  const source = targetSource(target);
  const parent = targetParent(target);
  const { restorePath, priorPath, failedPath } = scratchPaths(
    target,
    scratchId,
  );
  const parentOwnerMode = "0:0:700";
  return [
    "set -eu",
    "umask 077",
    `test -d ${parent}`,
    `test ! -L ${parent}`,
    `test "$(/usr/bin/readlink -f -- ${parent})" = ${parent}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${parent})" = ${parentOwnerMode}`,
    `test -d ${restorePath}`,
    `test ! -L ${restorePath}`,
    `test "$(/usr/bin/readlink -f -- ${restorePath})" = ${restorePath}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${restorePath})" = ${targetOwnerMode(target)}`,
    recoverPriorCommand(target, priorPath, failedPath),
    `test ! -e ${priorPath}`,
    `test ! -L ${priorPath}`,
    `test ! -e ${failedPath}`,
    `test ! -L ${failedPath}`,
    `if [ -e ${source} ] || [ -L ${source} ]; then test -d ${source}; test ! -L ${source}; test "$(/usr/bin/readlink -f -- ${source})" = ${source}; test "$(/usr/bin/stat -c '%u:%g:%a' -- ${source})" = ${targetOwnerMode(target)}; /usr/bin/mv -- ${source} ${priorPath}; fi`,
    `/usr/bin/mv -- ${restorePath} ${source}`,
    `test -d ${source}`,
    `test ! -L ${source}`,
    `test "$(/usr/bin/readlink -f -- ${source})" = ${source}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${source})" = ${targetOwnerMode(target)}`,
    `if [ -e ${priorPath} ] || [ -L ${priorPath} ]; then /usr/bin/mv -- ${priorPath} ${failedPath}; fi`,
    `if [ -e ${failedPath} ] || [ -L ${failedPath} ]; then /usr/bin/rm -rf -- ${failedPath}; fi`,
  ].join("\n");
};

type ArchiveDigest = { sizeBytes: number; sha256: string };

const parseArchiveDigest = (stdout: string): ArchiveDigest => {
  const match =
    /^STELLA_ARCHIVE_SIZE=([0-9]+)\r?\nSTELLA_ARCHIVE_SHA256=([0-9a-f]{64})\r?\n?$/u.exec(
      stdout,
    );
  if (!match) throw new Error("Turn state archive digest output is invalid.");
  const sizeBytes = Number(match[1]);
  const sha256 = match[2]!;
  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > TURN_STATE_MAX_ARCHIVE_BYTES ||
    !HEX_SHA256.test(sha256)
  ) {
    throw new Error("Turn state archive exceeds its bounded object contract.");
  }
  return { sizeBytes, sha256 };
};

const assertArchiveKey = (
  key: string,
  kind: TurnStateObjectKind,
): ArchiveKeyParts => {
  const match = ARCHIVE_KEY.exec(key);
  if (
    !match ||
    match[0] !== key ||
    match[4] !== kind ||
    new TextEncoder().encode(key).byteLength > 1_024
  ) {
    throw new Error("Turn state archive key was not pre-registered.");
  }
  return {
    ownerHash: match[1]!,
    workspaceHash: match[2]!,
    operationId: match[3]!,
    pairAddress: key.slice(0, -`/${kind}.sqsh`.length),
    kind,
  };
};

type ArchiveExpectation = Pick<
  TurnStateArchive,
  "kind" | "format" | "key" | "sizeBytes" | "sha256" | "referencedKeys" | "treeDigest"
> & { target: TurnStateArchiveTarget };

export const turnStateArchiveMetadata = (
  archive: Pick<
    TurnStateArchive,
    "kind" | "key" | "sizeBytes" | "sha256"
  > &
    Partial<Pick<TurnStateArchive, "format" | "treeDigest">>,
  target: TurnStateArchiveTarget,
): Record<string, string> => {
  if (archive.kind !== target.kind) {
    throw new Error("Turn state archive metadata target kind does not match.");
  }
  const format = archive.format ?? TURN_STATE_OBJECT_FORMAT;
  return {
    stellaSchemaVersion: String(TURN_STATE_SCHEMA_VERSION),
    stellaKind: archive.kind,
    stellaFormat: format,
    stellaKey: archive.key,
    stellaDirectory: targetSource(target),
    stellaSizeBytes: String(archive.sizeBytes),
    stellaSha256: archive.sha256,
    stellaComplete: "true",
    ...(archive.treeDigest ? { stellaTreeDigest: archive.treeDigest } : {}),
  };
};

const exactMetadata = (archive: ArchiveExpectation): Record<string, string> =>
  turnStateArchiveMetadata(archive, archive.target);

const sameMetadata = (
  actual: Record<string, string> | undefined,
  expected: Record<string, string>,
): boolean => {
  if (!actual) return false;
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  return (
    actualKeys.length === expectedKeys.length &&
    expectedKeys.every(
      (key, index) =>
        actualKeys[index] === key && actual[key] === expected[key],
    )
  );
};

export const turnStateArchiveMetadataMatches = (
  actual: Record<string, string> | undefined,
  archive: Pick<
    TurnStateArchive,
    "kind" | "key" | "sizeBytes" | "sha256"
  > &
    Partial<Pick<TurnStateArchive, "format" | "treeDigest">>,
  target: TurnStateArchiveTarget,
): boolean => sameMetadata(actual, turnStateArchiveMetadata(archive, target));

const hexToArrayBuffer = (value: string): ArrayBuffer => {
  if (!HEX_SHA256.test(value)) {
    throw new Error("Turn state archive digest is invalid.");
  }
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes.buffer;
};

const arrayBufferHex = (value: ArrayBuffer | undefined): string | null => {
  if (!value || value.byteLength !== 32) return null;
  return Array.from(new Uint8Array(value), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
};

type StoredArchiveObject = Pick<
  R2Object,
  "key" | "size" | "etag" | "checksums" | "httpMetadata" | "customMetadata"
>;

const assertStoredObject = (
  stored: StoredArchiveObject,
  expected: ArchiveExpectation,
  expectedEtag?: string,
): void => {
  const etag = stored.etag;
  if (
    stored.key !== expected.key ||
    stored.size !== expected.sizeBytes ||
    typeof etag !== "string" ||
    etag.length === 0 ||
    etag.length > 512 ||
    /[\u0000-\u001f\u007f]/u.test(etag) ||
    (expectedEtag !== undefined && etag !== expectedEtag) ||
    stored.httpMetadata?.contentType !==
      turnStateArchiveContentType(expected.format) ||
    !sameMetadata(stored.customMetadata, exactMetadata(expected)) ||
    arrayBufferHex(stored.checksums.sha256) !== expected.sha256
  ) {
    throw new Error(
      "Turn state archive object conflicts with its reservation.",
    );
  }
};

const assertArchiveDescriptor = (
  archive: TurnStateArchive,
): ArchiveKeyParts => {
  const keyParts = assertArchiveKey(archive.key, archive.kind);
  if (
    archive.schemaVersion !== TURN_STATE_SCHEMA_VERSION ||
    (archive.format !== TURN_STATE_OBJECT_FORMAT &&
      archive.format !== TURN_STATE_CHUNKED_OBJECT_FORMAT) ||
    archive.complete !== true ||
    !Number.isSafeInteger(archive.sizeBytes) ||
    archive.sizeBytes <= 0 ||
    archive.sizeBytes > TURN_STATE_MAX_ARCHIVE_BYTES ||
    !HEX_SHA256.test(archive.sha256) ||
    typeof archive.etag !== "string" ||
    archive.etag.length === 0 ||
    archive.etag.length > 512 ||
    /[\u0000-\u001f\u007f]/u.test(archive.etag)
  ) {
    throw new Error("Turn state archive descriptor is invalid.");
  }
  if (archive.format === TURN_STATE_OBJECT_FORMAT) {
    if (
      archive.referencedKeys !== undefined ||
      archive.treeDigest !== undefined
    ) {
      throw new Error("Turn state archive descriptor is invalid.");
    }
  } else {
    if (archive.treeDigest !== undefined && !HEX_SHA256.test(archive.treeDigest)) {
      throw new Error("Turn state archive tree digest is invalid.");
    }
    if (archive.referencedKeys !== undefined) {
      if (
        !Array.isArray(archive.referencedKeys) ||
        archive.referencedKeys.length > TURN_STATE_MAX_REFERENCED_KEYS
      ) {
        throw new Error("Turn state archive referencedKeys is invalid.");
      }
      const seen = new Set<string>();
      for (const refKey of archive.referencedKeys) {
        assertArchiveKey(refKey, archive.kind);
        if (refKey === archive.key || seen.has(refKey)) {
          throw new Error("Turn state archive referencedKeys is invalid.");
        }
        seen.add(refKey);
      }
    }
  }
  return keyParts;
};

const asDescriptor = (
  expected: Pick<
    TurnStateArchive,
    "kind" | "format" | "key" | "sizeBytes" | "sha256" | "referencedKeys" | "treeDigest"
  >,
  stored: StoredArchiveObject,
): TurnStateArchive => ({
  schemaVersion: TURN_STATE_SCHEMA_VERSION,
  kind: expected.kind,
  format: expected.format,
  key: expected.key,
  sizeBytes: expected.sizeBytes,
  sha256: expected.sha256,
  etag: stored.etag,
  complete: true,
  ...(expected.referencedKeys !== undefined
    ? { referencedKeys: expected.referencedKeys }
    : {}),
  ...(expected.treeDigest !== undefined
    ? { treeDigest: expected.treeDigest }
    : {}),
});

const reusableStoredArchive = async (
  bucket: Pick<R2Bucket, "head">,
  expected: ArchiveExpectation,
): Promise<TurnStateArchive | null> => {
  const stored = await bucket.head(expected.key);
  if (!stored) return null;
  assertStoredObject(stored, expected);
  return asDescriptor(expected, stored);
};

const withScratchCleanup = async <T>(
  session: TurnStateArchiveSession,
  target: TurnStateArchiveTarget,
  scratchId: string,
  work: () => Promise<T>,
): Promise<T> => {
  let primaryFailed = false;
  try {
    return await work();
  } catch (error) {
    primaryFailed = true;
    throw error;
  } finally {
    try {
      await runOwnedLockedCommand(
        session,
        target,
        cleanupScratchCommand(target, scratchId),
        "Turn state archive scratch cleanup",
      );
    } catch (cleanupError) {
      if (!primaryFailed) throw cleanupError;
      console.error(
        JSON.stringify({
          level: "error",
          event: "turn_state_archive_scratch_cleanup_failed",
          targetKind: target.kind,
          errorName:
            cleanupError instanceof Error ? cleanupError.name : "UnknownError",
        }),
      );
    }
  }
};

const CHUNKED_CONTAINER_HELPER_JS = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const MODE = process.env.STELLA_MODE;
const SOURCE = process.env.STELLA_SOURCE;
const ARCHIVE = process.env.STELLA_ARCHIVE;
const BASE_INDEX = process.env.STELLA_BASE_INDEX || "";
const RESTORE_DIR = process.env.STELLA_RESTORE_DIR || "";
const SELF_KEY = process.env.STELLA_SELF_KEY || "";
const MAX_EXT = Number(process.env.STELLA_MAX_EXT || "8");
const MAX_MANIFEST_BYTES = Number(process.env.STELLA_MAX_MANIFEST_BYTES || String(16 * 1024 * 1024));
const MAX_RECONSTRUCTED_BYTES = Number(process.env.STELLA_MAX_RECONSTRUCTED_BYTES || String(512 * 1024 * 1024));

const MIN_CHUNK = 16 * 1024;
const AVG_CHUNK = 64 * 1024;
const MAX_CHUNK = 256 * 1024;
const CDC_MASK = 0x0000ffff; // 16 bits -> 64 KiB average
const HEADER_MAGIC = Buffer.from("STCK1\0\0\0", "ascii");
const TRAILER_MAGIC = Buffer.from("STCK1END", "ascii");
const RESTORE_MAGIC = Buffer.from("STRP1\0\0\0", "ascii");

const GEAR = new Uint32Array(256);
{
  let x = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    x = (x + 0x9e3779b9) >>> 0;
    let z = x;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    GEAR[i] = (z ^ (z >>> 16)) >>> 0;
  }
}

const hasZstd =
  typeof zlib.zstdCompressSync === "function" &&
  typeof zlib.zstdDecompressSync === "function";

const compressChunk = (buf, codec) =>
  codec === "zstd" ? zlib.zstdCompressSync(buf) : zlib.gzipSync(buf, { level: 3 });

const decompressChunk = (buf, codec) =>
  codec === "zstd" ? zlib.zstdDecompressSync(buf) : zlib.gunzipSync(buf);

const sha256Hex = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

const chunkSlices = (buf) => {
  const len = buf.length;
  if (len === 0) return [];
  if (len <= AVG_CHUNK) return [[0, len]];
  const out = [];
  let start = 0;
  while (start < len) {
    const remaining = len - start;
    if (remaining <= MIN_CHUNK) {
      out.push([start, len]);
      break;
    }
    const maxEnd = Math.min(len, start + MAX_CHUNK);
    let pos = start + MIN_CHUNK;
    let fp = 0;
    while (pos < maxEnd) {
      fp = ((fp << 1) + GEAR[buf[pos]]) >>> 0;
      pos += 1;
      if ((fp & CDC_MASK) === 0) break;
    }
    out.push([start, pos]);
    start = pos;
  }
  return out;
};

const walkTree = (root) => {
  const entries = [];
  const rootStat = fs.lstatSync(root);
  entries.push({
    path: "",
    type: "dir",
    mode: rootStat.mode & 0o7777,
    uid: rootStat.uid,
    gid: rootStat.gid,
  });
  const visit = (absDir, relDir) => {
    const names = fs.readdirSync(absDir);
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const absPath = path.join(absDir, name);
      const relPath = relDir ? relDir + "/" + name : name;
      const st = fs.lstatSync(absPath);
      if (st.isDirectory()) {
        entries.push({
          path: relPath,
          type: "dir",
          mode: st.mode & 0o7777,
          uid: st.uid,
          gid: st.gid,
        });
        visit(absPath, relPath);
      } else if (st.isSymbolicLink()) {
        entries.push({
          path: relPath,
          type: "symlink",
          mode: st.mode & 0o7777,
          uid: st.uid,
          gid: st.gid,
          target: fs.readlinkSync(absPath),
        });
      } else if (st.isFile()) {
        entries.push({
          path: relPath,
          type: "file",
          mode: st.mode & 0o7777,
          uid: st.uid,
          gid: st.gid,
          size: st.size,
          absPath,
        });
      }
    }
  };
  visit(root, "");
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
};

const computeTreeDigestFromEntries = (entries) => {
  const h = crypto.createHash("sha256");
  for (const e of entries) {
    if (e.type === "dir") {
      h.update("D\0" + e.path + "\0" + e.mode + "\0" + e.uid + "\0" + e.gid + "\n");
    } else if (e.type === "symlink") {
      h.update("L\0" + e.path + "\0" + e.uid + "\0" + e.gid + "\0" + e.target + "\n");
    } else if (e.type === "file") {
      h.update(
        "F\0" + e.path + "\0" + e.mode + "\0" + e.uid + "\0" + e.gid + "\0" + e.size + "\0" + e.sha256 + "\n",
      );
    }
  }
  return h.digest("hex");
};

const readExactSync = (fd, buf, offset) => {
  let filled = 0;
  while (filled < buf.length) {
    const n = fs.readSync(fd, buf, filled, buf.length - filled, offset + filled);
    if (n <= 0) {
      throw new Error("Unexpected EOF while reading archive/file.");
    }
    filled += n;
  }
};

const hashFileStreamSync = (absPath) => {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(absPath, "r");
  const tmp = Buffer.allocUnsafe(65536);
  try {
    for (;;) {
      const n = fs.readSync(fd, tmp, 0, tmp.length, null);
      if (n <= 0) break;
      h.update(tmp.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
};

const isUnsafeManifestPath = (p) => {
  if (typeof p !== "string") return true;
  if (p === "") return false;
  if (path.isAbsolute(p) || p.includes("\0") || p.includes("\\")) return true;
  const segments = p.split("/");
  return segments.some((seg) => seg === "" || seg === "." || seg === "..");
};

const packReadBuf = Buffer.allocUnsafe(MAX_CHUNK);

const chunkFileStreamSync = (absPath, fileSize) => {
  const fileHash = crypto.createHash("sha256");
  if (fileSize === 0) {
    return { sha256: fileHash.digest("hex"), chunks: [] };
  }
  const fd = fs.openSync(absPath, "r");
  try {
    if (fileSize <= AVG_CHUNK) {
      const slice = packReadBuf.subarray(0, fileSize);
      readExactSync(fd, slice, 0);
      fileHash.update(slice);
      const sha256 = fileHash.digest("hex");
      return {
        sha256,
        chunks: [{ sha256, size: fileSize, start: 0, end: fileSize }],
      };
    }
    const chunks = [];
    let start = 0;
    while (start < fileSize) {
      const remaining = fileSize - start;
      const toRead = Math.min(MAX_CHUNK, remaining);
      const win = packReadBuf.subarray(0, toRead);
      readExactSync(fd, win, start);
      let chunkLen;
      if (remaining <= MIN_CHUNK) {
        chunkLen = remaining;
      } else {
        let pos = MIN_CHUNK;
        let fp = 0;
        while (pos < toRead) {
          fp = ((fp << 1) + GEAR[win[pos]]) >>> 0;
          pos += 1;
          if ((fp & CDC_MASK) === 0) break;
        }
        chunkLen = pos;
      }
      const slice = win.subarray(0, chunkLen);
      fileHash.update(slice);
      chunks.push({
        sha256: sha256Hex(slice),
        size: chunkLen,
        start,
        end: start + chunkLen,
      });
      start += chunkLen;
    }
    return { sha256: fileHash.digest("hex"), chunks };
  } finally {
    fs.closeSync(fd);
  }
};

if (MODE === "digest") {
  const entries = walkTree(SOURCE);
  for (const e of entries) {
    if (e.type === "file") {
      e.sha256 = hashFileStreamSync(e.absPath);
    }
  }
  const treeDigest = computeTreeDigestFromEntries(entries);
  process.stdout.write("STELLA_TREE_DIGEST=" + treeDigest + "\n");
  process.exit(0);
}

if (MODE === "pack") {
  const codec = hasZstd ? "zstd" : "gzip";
  let base = null;
  if (BASE_INDEX && fs.existsSync(BASE_INDEX)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(BASE_INDEX, "utf8"));
      if (parsed && parsed.codec === codec && Array.isArray(parsed.objects) && parsed.chunks) {
        base = parsed;
      }
    } catch {
      base = null;
    }
  }

  const rawEntries = walkTree(SOURCE);
  let totalBytes = 0;
  const baseChunks = base ? base.chunks : {};
  // Stream-only: keep only source file locations (never raw chunk buffers) in RAM.
  const chunkSourceLoc = new Map(); // sha256 -> { absPath, start, end }
  const filePlans = [];

  for (const e of rawEntries) {
    if (e.type !== "file") {
      filePlans.push(e);
      continue;
    }
    totalBytes += e.size;
    if (MAX_RECONSTRUCTED_BYTES > 0 && totalBytes > MAX_RECONSTRUCTED_BYTES) {
      process.stdout.write("STELLA_CHUNKED_FALLBACK=reconstructed_size_limit\n");
      process.exit(0);
    }
    const { sha256, chunks: rawChunks } = chunkFileStreamSync(e.absPath, e.size);
    const chunks = [];
    for (const c of rawChunks) {
      chunks.push({ sha256: c.sha256, size: c.size });
      if (!chunkSourceLoc.has(c.sha256)) {
        chunkSourceLoc.set(c.sha256, { absPath: e.absPath, start: c.start, end: c.end });
      }
    }
    filePlans.push({
      path: e.path,
      type: "file",
      mode: e.mode,
      uid: e.uid,
      gid: e.gid,
      size: e.size,
      sha256,
      chunks,
    });
  }

  const treeDigest = computeTreeDigestFromEntries(filePlans);

  // Determine which external objects from base are referenced and apply tiered compaction.
  const liveCompressedByObj = new Map(); // baseObjIdx -> Set of sha256 (to avoid double counting)
  const liveBytesByObj = new Map();
  if (base) {
    for (const e of filePlans) {
      if (e.type !== "file") continue;
      for (const c of e.chunks) {
        const hit = baseChunks[c.sha256];
        if (!hit || hit[3] !== c.size) continue;
        const objIdx = hit[0];
        let seen = liveCompressedByObj.get(objIdx);
        if (!seen) {
          seen = new Set();
          liveCompressedByObj.set(objIdx, seen);
          liveBytesByObj.set(objIdx, 0);
        }
        if (!seen.has(c.sha256)) {
          seen.add(c.sha256);
          liveBytesByObj.set(objIdx, liveBytesByObj.get(objIdx) + hit[2]);
        }
      }
    }
  }

  const survivingBaseObjs = new Set();
  if (base) {
    for (const [objIdx, liveBytes] of liveBytesByObj.entries()) {
      const objSize = Array.isArray(base.objectSizes) ? (base.objectSizes[objIdx] || 0) : 0;
      // Drop bloated external objects (>1 MiB and <25% live) so they compact & GC.
      if (objSize > 1024 * 1024 && liveBytes < objSize * 0.25) continue;
      survivingBaseObjs.add(objIdx);
    }
    // Bound external object fan-out to MAX_EXT by compacting smallest delta objects first.
    if (survivingBaseObjs.size > MAX_EXT) {
      const sorted = [...survivingBaseObjs].sort(
        (a, b) => (liveBytesByObj.get(a) || 0) - (liveBytesByObj.get(b) || 0),
      );
      const dropCount = survivingBaseObjs.size - MAX_EXT;
      for (let i = 0; i < dropCount; i++) {
        survivingBaseObjs.delete(sorted[i]);
      }
    }
  }

  const objects = [SELF_KEY];
  const objectSizes = [0];
  const baseObjRemap = new Map();
  if (base) {
    for (const objIdx of [...survivingBaseObjs].sort((a, b) => a - b)) {
      baseObjRemap.set(objIdx, objects.length);
      objects.push(base.objects[objIdx]);
      objectSizes.push(Array.isArray(base.objectSizes) ? (base.objectSizes[objIdx] || 0) : 0);
    }
  }

  // Write STCK1 container: header + new compressed chunks + gzipped manifest + manifestLen + trailer.
  const fd = fs.openSync(ARCHIVE, "w", 0o600);
  let fdClosed = false;
  let cursor = 0;
  let reusedBytes = 0;
  let newBytes = 0;
  const writtenNewChunks = new Map(); // sha256 -> { offset, csize }
  const manifestEntries = [];

  try {
    fs.writeSync(fd, HEADER_MAGIC);
    cursor += HEADER_MAGIC.length;

    for (const e of filePlans) {
      if (e.type !== "file") {
        manifestEntries.push(e);
        continue;
      }
      const resolvedChunks = [];
      for (const c of e.chunks) {
        const hit = base ? baseChunks[c.sha256] : null;
        if (hit && hit[3] === c.size && baseObjRemap.has(hit[0])) {
          reusedBytes += c.size;
          resolvedChunks.push({
            sha256: c.sha256,
            size: c.size,
            obj: baseObjRemap.get(hit[0]),
            offset: hit[1],
            csize: hit[2],
          });
          continue;
        }
        let placed = writtenNewChunks.get(c.sha256);
        if (!placed) {
          const loc = chunkSourceLoc.get(c.sha256);
          if (!loc) throw new Error("Missing chunk source: " + c.sha256);
          const rawLen = loc.end - loc.start;
          const raw = packReadBuf.subarray(0, rawLen);
          const sfd = fs.openSync(loc.absPath, "r");
          try {
            readExactSync(sfd, raw, loc.start);
          } finally {
            fs.closeSync(sfd);
          }
          const compressed = compressChunk(raw, codec);
          const offset = cursor;
          fs.writeSync(fd, compressed);
          cursor += compressed.length;
          placed = { offset, csize: compressed.length };
          writtenNewChunks.set(c.sha256, placed);
          newBytes += c.size;
        }
        resolvedChunks.push({
          sha256: c.sha256,
          size: c.size,
          obj: 0,
          offset: placed.offset,
          csize: placed.csize,
        });
      }
      manifestEntries.push({
        path: e.path,
        type: "file",
        mode: e.mode,
        uid: e.uid,
        gid: e.gid,
        size: e.size,
        sha256: e.sha256,
        chunks: resolvedChunks,
      });
    }

    const manifest = {
      version: 1,
      codec,
      treeDigest,
      totalBytes,
      objects,
      objectSizes,
      entries: manifestEntries,
    };
    const manifestRaw = Buffer.from(JSON.stringify(manifest), "utf8");
    const manifestGz = zlib.gzipSync(manifestRaw, { level: 6 });
    if (
      MAX_MANIFEST_BYTES > 0 &&
      (manifestRaw.length > MAX_MANIFEST_BYTES || manifestGz.length > MAX_MANIFEST_BYTES)
    ) {
      fs.closeSync(fd);
      fdClosed = true;
      try { fs.rmSync(ARCHIVE, { force: true }); } catch {}
      process.stdout.write("STELLA_CHUNKED_FALLBACK=manifest_size_limit\n");
      process.exit(0);
    }
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(manifestGz.length, 0);
    fs.writeSync(fd, manifestGz);
    fs.writeSync(fd, lenBuf);
    fs.writeSync(fd, TRAILER_MAGIC);
    cursor += manifestGz.length + 4 + TRAILER_MAGIC.length;
  } finally {
    if (!fdClosed) fs.closeSync(fd);
  }
  fs.chmodSync(ARCHIVE, 0o600);

  const archiveSha = hashFileStreamSync(ARCHIVE);
  const referencedKeys = objects.slice(1);
  process.stdout.write(
    "STELLA_ARCHIVE_SIZE=" + cursor + "\n" +
    "STELLA_ARCHIVE_SHA256=" + archiveSha + "\n" +
    "STELLA_TREE_DIGEST=" + treeDigest + "\n" +
    "STELLA_REFERENCED_KEYS=" + JSON.stringify(referencedKeys) + "\n" +
    "STELLA_STATS=" + JSON.stringify({
      totalBytes,
      reusedBytes,
      newBytes,
      uploadBytes: cursor,
      referencedObjects: referencedKeys.length,
    }) + "\n",
  );
  process.exit(0);
}

if (MODE === "extract") {
  // Stream-index the STRP1 restore bundle on disk without reading the whole bundle into RAM.
  const bfd = fs.openSync(ARCHIVE, "r");
  let manifest;
  let codec;
  const chunkIndex = new Map(); // sha256 -> { offset, csize }
  try {
    const bSize = fs.fstatSync(bfd).size;
    if (bSize < 16) {
      throw new Error("Invalid chunked restore bundle header.");
    }
    const hdr = Buffer.allocUnsafe(12);
    readExactSync(bfd, hdr, 0);
    if (!hdr.subarray(0, 8).equals(RESTORE_MAGIC)) {
      throw new Error("Invalid chunked restore bundle header.");
    }
    let pos = 12;
    const manifestLen = hdr.readUInt32BE(8);
    if (manifestLen === 0 || pos + manifestLen + 4 > bSize) {
      throw new Error("Invalid chunked restore bundle manifest length.");
    }
    const manifestGz = Buffer.allocUnsafe(manifestLen);
    readExactSync(bfd, manifestGz, pos);
    pos += manifestLen;
    manifest = JSON.parse(zlib.gunzipSync(manifestGz).toString("utf8"));
    if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.entries)) {
      throw new Error("Invalid chunked manifest.");
    }
    codec = manifest.codec;
    if (codec !== "zstd" && codec !== "gzip") {
      throw new Error("Unsupported chunk codec: " + codec);
    }
    const countBuf = Buffer.allocUnsafe(4);
    readExactSync(bfd, countBuf, pos);
    pos += 4;
    const chunkCount = countBuf.readUInt32BE(0);
    const chunkHdr = Buffer.allocUnsafe(36);
    for (let i = 0; i < chunkCount; i++) {
      if (pos + 36 > bSize) {
        throw new Error("Truncated chunk header in restore bundle.");
      }
      readExactSync(bfd, chunkHdr, pos);
      pos += 36;
      const sha = chunkHdr.subarray(0, 32).toString("hex");
      const csize = chunkHdr.readUInt32BE(32);
      if (pos + csize > bSize) {
        throw new Error("Truncated chunk payload in restore bundle.");
      }
      chunkIndex.set(sha, { offset: pos, csize });
      pos += csize;
    }
    if (pos !== bSize) {
      throw new Error("Unexpected trailing bytes in restore bundle.");
    }

    fs.mkdirSync(RESTORE_DIR, { mode: 0o700 });
    const dirEntries = [];

    for (const e of manifest.entries) {
      if (isUnsafeManifestPath(e.path)) {
        throw new Error("Unsafe manifest path: " + e.path);
      }
      const full = e.path ? path.join(RESTORE_DIR, e.path) : RESTORE_DIR;
      if (e.type === "dir") {
        if (e.path) fs.mkdirSync(full, { recursive: true, mode: 0o700 });
        dirEntries.push({ full, entry: e });
      }
    }

    for (const e of manifest.entries) {
      if (e.type === "file") {
        const full = path.join(RESTORE_DIR, e.path);
        fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
        const fd = fs.openSync(full, "w", 0o600);
        const fileHash = crypto.createHash("sha256");
        let written = 0;
        try {
          for (const c of e.chunks) {
            const loc = chunkIndex.get(c.sha256);
            if (!loc) {
              throw new Error("Missing chunk in restore bundle: " + c.sha256);
            }
            const compressed = Buffer.allocUnsafe(loc.csize);
            readExactSync(bfd, compressed, loc.offset);
            const raw = decompressChunk(compressed, codec);
            if (raw.length !== c.size || sha256Hex(raw) !== c.sha256) {
              throw new Error("Chunk integrity check failed: " + c.sha256);
            }
            fs.writeSync(fd, raw);
            fileHash.update(raw);
            written += raw.length;
          }
        } finally {
          fs.closeSync(fd);
        }
        if (written !== e.size || fileHash.digest("hex") !== e.sha256) {
          throw new Error("File integrity check failed: " + e.path);
        }
        fs.chmodSync(full, e.mode);
        try { fs.chownSync(full, e.uid, e.gid); } catch {}
      } else if (e.type === "symlink") {
        const full = path.join(RESTORE_DIR, e.path);
        fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
        fs.symlinkSync(e.target, full);
        try { fs.lchownSync(full, e.uid, e.gid); } catch {}
      }
    }

    // Apply directory permissions/ownership bottom-up so read-only dirs do not block children.
    dirEntries.sort((a, b) => b.entry.path.length - a.entry.path.length);
    for (const { full, entry } of dirEntries) {
      fs.chmodSync(full, entry.mode);
      try { fs.chownSync(full, entry.uid, entry.gid); } catch {}
    }
  } finally {
    fs.closeSync(bfd);
  }

  // Verify restored tree digest byte-for-byte (streaming).
  const verifiedEntries = walkTree(RESTORE_DIR);
  for (const e of verifiedEntries) {
    if (e.type === "file") {
      e.sha256 = hashFileStreamSync(e.absPath);
    }
  }
  const actualDigest = computeTreeDigestFromEntries(verifiedEntries);
  if (actualDigest !== manifest.treeDigest) {
    throw new Error("Restored tree digest mismatch: expected " + manifest.treeDigest + " got " + actualDigest);
  }
  process.stdout.write("STELLA_RESTORE_OK=1\n");
  process.exit(0);
}

throw new Error("Unknown STELLA_MODE: " + MODE);
`;

const quoteSh = (value: string): string =>
  `'${value.replace(/'/gu, "'\\''")}'`;

const runChunkedHelperCommand = (env: Record<string, string>): string => {
  const exports = Object.entries(env)
    .map(([k, v]) => `${k}=${quoteSh(v)}`)
    .join(" ");
  return [
    'if [ -x /usr/local/bin/node ]; then STELLA_NODE=/usr/local/bin/node; else STELLA_NODE="$(command -v node)"; fi',
    `${exports} "$STELLA_NODE" - <<'STELLA_CHUNKED_EOF'`,
    CHUNKED_CONTAINER_HELPER_JS,
    "STELLA_CHUNKED_EOF",
  ].join("\n");
};

type ChunkedWriteLimits = {
  maxManifestBytes?: number;
  maxReconstructedBytes?: number;
};

const buildChunkedArchiveCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
  selfKey: string,
  hasBaseIndex: boolean,
  limits?: ChunkedWriteLimits,
): string => {
  const source = targetSource(target);
  const { archivePath, baseIndexPath, priorPath, failedPath } = scratchPaths(
    target,
    scratchId,
  );
  const maxManifestBytes =
    limits?.maxManifestBytes ?? CHUNKED_MAX_WRITE_MANIFEST_BYTES;
  const maxReconstructedBytes =
    limits?.maxReconstructedBytes ?? CHUNKED_MAX_RECONSTRUCTED_BYTES;
  return [
    "set -eu",
    "umask 077",
    recoverPriorCommand(target, priorPath, failedPath),
    `test -d ${source}`,
    `test ! -L ${source}`,
    `test "$(/usr/bin/readlink -f -- ${source})" = ${source}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${source})" = ${targetOwnerMode(target)}`,
    runChunkedHelperCommand({
      STELLA_MODE: "pack",
      STELLA_SOURCE: source,
      STELLA_ARCHIVE: archivePath,
      STELLA_BASE_INDEX: hasBaseIndex ? baseIndexPath : "",
      STELLA_SELF_KEY: selfKey,
      STELLA_MAX_EXT: String(CHUNKED_MAX_EXTERNAL_OBJECTS),
      STELLA_MAX_MANIFEST_BYTES: String(maxManifestBytes),
      STELLA_MAX_RECONSTRUCTED_BYTES: String(maxReconstructedBytes),
    }),
    `if [ -e ${archivePath} ] || [ -L ${archivePath} ]; then`,
    `  test -f ${archivePath}`,
    `  test ! -L ${archivePath}`,
    `  test "$(/usr/bin/stat -c '%u:%g:%a:%h' -- ${archivePath})" = 0:0:600:1`,
    "fi",
  ].join("\n");
};

const currentChunkedTreeDigestCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  const source = targetSource(target);
  const { priorPath, failedPath } = scratchPaths(target, scratchId);
  return [
    "set -eu",
    "umask 077",
    `if [ -d ${source} ] && [ ! -L ${source} ] && [ "$(/usr/bin/readlink -f -- ${source})" = ${source} ] && [ "$(/usr/bin/stat -c '%u:%g:%a' -- ${source})" = ${targetOwnerMode(target)} ] && [ ! -e ${priorPath} ] && [ ! -L ${priorPath} ] && [ ! -e ${failedPath} ] && [ ! -L ${failedPath} ]; then`,
    runChunkedHelperCommand({
      STELLA_MODE: "digest",
      STELLA_SOURCE: source,
      STELLA_ARCHIVE: "",
    }),
    "else",
    "  printf 'STELLA_ARCHIVE_ABSENT=1\\n'",
    "fi",
  ].join("\n");
};

const extractChunkedArchiveCommand = (
  target: TurnStateArchiveTarget,
  scratchId: string,
): string => {
  const parent = targetParent(target);
  const { archivePath, restorePath } = scratchPaths(target, scratchId);
  const parentOwnerMode = "0:0:700";
  return [
    "set -eu",
    "umask 077",
    `test -d ${parent}`,
    `test ! -L ${parent}`,
    `test "$(/usr/bin/readlink -f -- ${parent})" = ${parent}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${parent})" = ${parentOwnerMode}`,
    `test ! -e ${restorePath}`,
    `test ! -L ${restorePath}`,
    runChunkedHelperCommand({
      STELLA_MODE: "extract",
      STELLA_SOURCE: "",
      STELLA_ARCHIVE: archivePath,
      STELLA_RESTORE_DIR: restorePath,
    }),
    `test -d ${restorePath}`,
    `test ! -L ${restorePath}`,
    `test "$(/usr/bin/readlink -f -- ${restorePath})" = ${restorePath}`,
    `test "$(/usr/bin/stat -c '%u:%g:%a' -- ${restorePath})" = ${targetOwnerMode(target)}`,
  ].join("\n");
};

type ChunkedPackOutput =
  | {
      kind: "fallback";
      fallbackReason: string;
    }
  | {
      kind: "packed";
      sizeBytes: number;
      sha256: string;
      treeDigest: string;
      referencedKeys: string[];
      stats: UploadTurnStateArchiveResult["stats"];
    };

const parseChunkedPackOutput = (stdout: string): ChunkedPackOutput => {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    const eq = line.indexOf("=");
    if (eq > 0) values.set(line.slice(0, eq), line.slice(eq + 1));
  }
  const fallbackReason = values.get("STELLA_CHUNKED_FALLBACK");
  if (fallbackReason && /^[a-z0-9_]+$/u.test(fallbackReason)) {
    return { kind: "fallback", fallbackReason };
  }
  const sizeBytes = Number(values.get("STELLA_ARCHIVE_SIZE"));
  const sha256 = values.get("STELLA_ARCHIVE_SHA256") ?? "";
  const treeDigest = values.get("STELLA_TREE_DIGEST") ?? "";
  const rawRefs = values.get("STELLA_REFERENCED_KEYS") ?? "[]";
  const rawStats = values.get("STELLA_STATS") ?? "{}";
  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > TURN_STATE_MAX_ARCHIVE_BYTES ||
    !HEX_SHA256.test(sha256) ||
    !HEX_SHA256.test(treeDigest)
  ) {
    throw new Error("Chunked turn state archive output is invalid.");
  }
  const referencedKeys = JSON.parse(rawRefs) as unknown;
  if (
    !Array.isArray(referencedKeys) ||
    referencedKeys.length > TURN_STATE_MAX_REFERENCED_KEYS ||
    !referencedKeys.every((k) => typeof k === "string")
  ) {
    throw new Error("Chunked turn state archive referencedKeys is invalid.");
  }
  const stats = JSON.parse(rawStats) as UploadTurnStateArchiveResult["stats"];
  return { kind: "packed", sizeBytes, sha256, treeDigest, referencedKeys, stats };
};

const gunzipBytes = async (compressed: Uint8Array): Promise<Uint8Array> => {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer
    .write(compressed as Uint8Array<ArrayBuffer>)
    .then(() => writer.close());
  const chunks: Uint8Array[] = [];
  const reader = ds.readable.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > CHUNKED_MAX_MANIFEST_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("Chunked turn state manifest exceeds maximum size.");
    }
  }
  await writePromise;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const gzipBytes = async (raw: Uint8Array): Promise<Uint8Array> => {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const writePromise = writer
    .write(raw as Uint8Array<ArrayBuffer>)
    .then(() => writer.close());
  const chunks: Uint8Array[] = [];
  const reader = cs.readable.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const readBodyBytes = async (stored: R2ObjectBody | R2Object): Promise<Uint8Array> => {
  const body = objectBody(stored) as ReadableStream<Uint8Array>;
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const readChunkedManifestFromR2 = async (
  bucket: Pick<R2Bucket, "get">,
  archive: Pick<TurnStateArchive, "key" | "etag" | "sizeBytes">,
): Promise<{ manifest: ChunkedManifest; manifestGz: Uint8Array }> => {
  const probeLen = Math.min(archive.sizeBytes, CHUNKED_MANIFEST_SUFFIX_PROBE_BYTES);
  const probeObj = await bucket.get(archive.key, {
    onlyIf: { etagMatches: archive.etag },
    range: { suffix: probeLen },
  });
  if (!probeObj) {
    throw new Error("Chunked turn state archive is missing.");
  }
  let tail = await readBodyBytes(probeObj);
  if (tail.byteLength < 12) {
    throw new Error("Chunked turn state archive is truncated.");
  }
  const trailer = new TextDecoder().decode(tail.subarray(tail.byteLength - 8));
  if (trailer !== CHUNKED_TRAILER_MAGIC) {
    throw new Error("Chunked turn state archive trailer is invalid.");
  }
  const view = new DataView(
    tail.buffer,
    tail.byteOffset + tail.byteLength - 12,
    4,
  );
  const manifestLen = view.getUint32(0, false);
  if (manifestLen === 0 || manifestLen > CHUNKED_MAX_MANIFEST_BYTES) {
    throw new Error("Chunked turn state manifest length is invalid.");
  }
  const needed = manifestLen + 12;
  if (tail.byteLength < needed) {
    const fullObj = await bucket.get(archive.key, {
      onlyIf: { etagMatches: archive.etag },
      range: { suffix: needed },
    });
    if (!fullObj) {
      throw new Error("Chunked turn state archive manifest fetch failed.");
    }
    tail = await readBodyBytes(fullObj);
    if (tail.byteLength < needed) {
      throw new Error("Chunked turn state archive manifest is truncated.");
    }
  }
  const manifestGz = tail.subarray(
    tail.byteLength - needed,
    tail.byteLength - 12,
  );
  const manifestRaw = await gunzipBytes(manifestGz);
  const manifest = JSON.parse(
    new TextDecoder().decode(manifestRaw),
  ) as ChunkedManifest;
  if (
    !manifest ||
    manifest.version !== 1 ||
    (manifest.codec !== "zstd" && manifest.codec !== "gzip") ||
    !HEX_SHA256.test(manifest.treeDigest) ||
    !Array.isArray(manifest.objects) ||
    manifest.objects.length === 0 ||
    !Array.isArray(manifest.entries)
  ) {
    throw new Error("Chunked turn state manifest is invalid.");
  }
  // Ensure objectSizes[0] records the archive's actual size for future dead-byte compaction.
  if (!Array.isArray(manifest.objectSizes)) {
    manifest.objectSizes = manifest.objects.map(() => 0);
  }
  manifest.objectSizes[0] = archive.sizeBytes;
  return { manifest, manifestGz };
};

const buildBaseIndexJson = (manifest: ChunkedManifest): string => {
  const chunks: Record<string, [number, number, number, number]> = {};
  for (const entry of manifest.entries) {
    if (entry.type !== "file") continue;
    for (const c of entry.chunks) {
      if (!Object.hasOwn(chunks, c.sha256)) {
        chunks[c.sha256] = [c.obj, c.offset, c.csize, c.size];
      }
    }
  }
  return JSON.stringify({
    codec: manifest.codec,
    objects: manifest.objects,
    objectSizes: manifest.objectSizes,
    chunks,
  });
};

const createRestoreBundleStream = async (args: {
  bucket: Pick<R2Bucket, "get">;
  archive: TurnStateArchive;
  manifest: ChunkedManifest;
  manifestGz: Uint8Array;
}): Promise<{ stream: ReadableStream<Uint8Array>; totalBytes: number }> => {
  const { bucket, archive, manifest, manifestGz } = args;
  const allowedKeys = new Set<string>([
    archive.key,
    ...(archive.referencedKeys ?? []),
  ]);
  if (manifest.objects[0] !== archive.key) {
    throw new Error("Chunked manifest self key mismatch.");
  }
  for (const objKey of manifest.objects) {
    if (!allowedKeys.has(objKey)) {
      throw new Error("Chunked manifest references an unauthorized object.");
    }
  }
  if (
    !Number.isSafeInteger(manifest.totalBytes) ||
    manifest.totalBytes < 0 ||
    manifest.totalBytes > CHUNKED_MAX_RECONSTRUCTED_BYTES
  ) {
    throw new Error("Chunked turn state manifest exceeds reconstructed size limit.");
  }

  // Deduplicate all unique chunks needed across all files and validate reconstructed size.
  const uniqueByObj = new Map<number, Map<string, ChunkedManifestChunk>>();
  let reconstructedBytes = 0;
  for (const entry of manifest.entries) {
    if (entry.type !== "file") continue;
    if (
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      reconstructedBytes + entry.size > CHUNKED_MAX_RECONSTRUCTED_BYTES
    ) {
      throw new Error("Chunked turn state manifest exceeds reconstructed size limit.");
    }
    reconstructedBytes += entry.size;
    for (const c of entry.chunks) {
      if (
        !HEX_SHA256.test(c.sha256) ||
        !Number.isSafeInteger(c.size) ||
        c.size <= 0 ||
        !Number.isSafeInteger(c.obj) ||
        c.obj < 0 ||
        c.obj >= manifest.objects.length ||
        !Number.isSafeInteger(c.offset) ||
        c.offset < CHUNKED_HEADER_MAGIC.length ||
        !Number.isSafeInteger(c.csize) ||
        c.csize <= 0
      ) {
        throw new Error("Chunked manifest contains an invalid chunk pointer.");
      }
      let bySha = uniqueByObj.get(c.obj);
      if (!bySha) {
        bySha = new Map();
        uniqueByObj.set(c.obj, bySha);
      }
      if (!bySha.has(c.sha256)) bySha.set(c.sha256, c);
    }
  }

  // Coalesce sorted, strictly non-overlapping chunks per object into bounded byte ranges.
  type RangeTask = {
    objectKey: string;
    etag?: string;
    start: number;
    end: number;
    chunks: ChunkedManifestChunk[];
  };
  const tasks: RangeTask[] = [];
  for (const [objIdx, bySha] of uniqueByObj.entries()) {
    const objectKey = manifest.objects[objIdx]!;
    const sorted = [...bySha.values()].sort((a, b) => a.offset - b.offset);
    let current: RangeTask | null = null;
    for (const chunk of sorted) {
      const cStart = chunk.offset;
      const cEnd = chunk.offset + chunk.csize;
      if (
        current &&
        cStart >= current.end &&
        cStart <= current.end + CHUNKED_RANGE_COALESCE_GAP_BYTES &&
        cEnd - current.start <= CHUNKED_MAX_COALESCED_RANGE_BYTES
      ) {
        current.end = cEnd;
        current.chunks.push(chunk);
      } else {
        current = {
          objectKey,
          ...(objIdx === 0 ? { etag: archive.etag } : {}),
          start: cStart,
          end: cEnd,
          chunks: [chunk],
        };
        tasks.push(current);
      }
    }
  }

  // Compute exact STRP1 binary restore bundle size upfront:
  // [8B magic][4B manifestGzLen][manifestGz][4B chunkCount][chunkCount * (32B sha256 + 4B csize + csize bytes)]
  const finalManifestGz =
    manifestGz.byteLength > 0
      ? manifestGz
      : await gzipBytes(new TextEncoder().encode(JSON.stringify(manifest)));
  if (finalManifestGz.byteLength > CHUNKED_MAX_MANIFEST_BYTES) {
    throw new Error("Chunked turn state manifest exceeds maximum size.");
  }
  let uniqueChunkCount = 0;
  let totalBytes = 8 + 4 + finalManifestGz.byteLength + 4;
  for (const task of tasks) {
    for (const chunk of task.chunks) {
      uniqueChunkCount += 1;
      totalBytes += 32 + 4 + chunk.csize;
    }
  }

  // Stream R2 Range GETs directly into a TransformStream with backpressure — never
  // buffering full ranges or the full bundle in Worker RAM.
  const pipe = new TransformStream<Uint8Array, Uint8Array>();
  const writer = pipe.writable.getWriter();
  let cancelled = false;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const produce = async (): Promise<void> => {
    try {
      const prefix = new Uint8Array(12);
      prefix.set(new TextEncoder().encode(RESTORE_BUNDLE_MAGIC), 0);
      new DataView(prefix.buffer).setUint32(
        8,
        finalManifestGz.byteLength,
        false,
      );
      await writer.write(prefix);
      await writer.write(finalManifestGz);
      const countBuf = new Uint8Array(4);
      new DataView(countBuf.buffer).setUint32(0, uniqueChunkCount, false);
      await writer.write(countBuf);

      for (const task of tasks) {
        if (cancelled) return;
        const length = task.end - task.start;
        const stored = await bucket.get(task.objectKey, {
          ...(task.etag ? { onlyIf: { etagMatches: task.etag } } : {}),
          range: { offset: task.start, length },
        });
        if (!stored) {
          throw new Error(
            `Chunked turn state object is missing: ${task.objectKey}`,
          );
        }
        const body = objectBody(stored) as ReadableStream<Uint8Array>;
        const reader = body.getReader();
        activeReader = reader;
        let rangePos = task.start;
        let chunkIdx = 0;
        let headerEmitted = false;
        try {
          for (;;) {
            if (cancelled) {
              await reader.cancel().catch(() => undefined);
              return;
            }
            const { done, value } = await reader.read();
            if (done) break;
            let vOff = 0;
            while (vOff < value.byteLength && chunkIdx < task.chunks.length) {
              const chunk = task.chunks[chunkIdx]!;
              const cStart = chunk.offset;
              const cEnd = chunk.offset + chunk.csize;
              if (rangePos < cStart) {
                const skip = Math.min(cStart - rangePos, value.byteLength - vOff);
                rangePos += skip;
                vOff += skip;
                continue;
              }
              if (!headerEmitted) {
                const chunkHdr = new Uint8Array(36);
                chunkHdr.set(new Uint8Array(hexToArrayBuffer(chunk.sha256)), 0);
                new DataView(chunkHdr.buffer).setUint32(32, chunk.csize, false);
                await writer.write(chunkHdr);
                headerEmitted = true;
              }
              const take = Math.min(cEnd - rangePos, value.byteLength - vOff);
              const slice =
                vOff === 0 && take === value.byteLength
                  ? value
                  : value.subarray(vOff, vOff + take);
              await writer.write(slice);
              rangePos += take;
              vOff += take;
              if (rangePos === cEnd) {
                chunkIdx += 1;
                headerEmitted = false;
              }
            }
            if (vOff < value.byteLength) {
              rangePos += value.byteLength - vOff;
            }
          }
          if (rangePos !== task.end || chunkIdx !== task.chunks.length) {
            throw new Error(
              `Chunked turn state range read was truncated: ${task.objectKey}`,
            );
          }
        } finally {
          if (activeReader === reader) activeReader = null;
          reader.releaseLock();
        }
      }
      if (!cancelled) {
        await writer.close();
      }
    } catch (error) {
      cancelled = true;
      if (activeReader) {
        await activeReader.cancel().catch(() => undefined);
        activeReader = null;
      }
      await writer.abort(error).catch(() => undefined);
    } finally {
      writer.releaseLock();
    }
  };

  void produce();

  const readable = pipe.readable;
  const wrapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const reader = readable.getReader();
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } finally {
        reader.releaseLock();
      }
    },
    async cancel(reason) {
      cancelled = true;
      if (activeReader) {
        await activeReader.cancel(reason).catch(() => undefined);
        activeReader = null;
      }
      await readable.cancel(reason).catch(() => undefined);
    },
  });

  return { stream: wrapped, totalBytes };
};

export const uploadTurnStateArchive = async (args: {
  session: TurnStateArchiveSession;
  bucket: Pick<R2Bucket, "head" | "put" | "get">;
  key: string;
  target: TurnStateArchiveTarget;
  baseArchive?: TurnStateArchive;
  format?: TurnStateObjectFormat;
  chunkedLimits?: ChunkedWriteLimits;
  onStep?: (step: string) => void;
}): Promise<UploadTurnStateArchiveResult> => {
  assertArchiveKey(args.key, args.target.kind);
  const format = args.format ?? DEFAULT_TURN_STATE_ARCHIVE_FORMAT;
  const step = args.onStep ?? (() => undefined);
  const scratchId = newScratchId();
  const { archivePath, baseIndexPath } = scratchPaths(args.target, scratchId);
  return await withScratchCleanup(
    args.session,
    args.target,
    scratchId,
    async () => {
      let expected: ArchiveExpectation | undefined;
      let stats: UploadTurnStateArchiveResult["stats"];
      let scratchClaimed = false;

      if (format === TURN_STATE_CHUNKED_OBJECT_FORMAT) {
        let baseIndexJson: string | null = null;
        if (
          args.baseArchive &&
          args.baseArchive.format === TURN_STATE_CHUNKED_OBJECT_FORMAT
        ) {
          try {
            const { manifest } = await readChunkedManifestFromR2(
              args.bucket,
              args.baseArchive,
            );
            baseIndexJson = buildBaseIndexJson(manifest);
            step("baseManifestLoaded");
          } catch {
            // If the base manifest cannot be read, fall back cleanly to a full chunked snapshot.
            baseIndexJson = null;
          }
        }
        // Always deliver baseIndexJson via session.writeFile (never inline into bash -c)
        // so large file counts cannot exceed Linux MAX_ARG_STRLEN (128 KiB).
        let hasBaseIndex = false;
        if (baseIndexJson !== null) {
          await runLockedCommand(
            args.session,
            args.target,
            [
              claimTargetScratchCommand(args.target, scratchId),
              prepareScratchCommand(args.target, scratchId),
            ].join("\n"),
            "Turn state archive scratch preparation",
          );
          scratchClaimed = true;
          const writeBase = await args.session.writeFile(
            baseIndexPath,
            baseIndexJson,
            { encoding: "utf-8" },
          );
          hasBaseIndex = writeBase.success === true;
        }
        const packCmd = scratchClaimed
          ? [
              heartbeatTargetScratchCommand(args.target, scratchId),
              buildChunkedArchiveCommand(
                args.target,
                scratchId,
                args.key,
                hasBaseIndex,
                args.chunkedLimits,
              ),
              heartbeatTargetScratchCommand(args.target, scratchId),
            ].join("\n")
          : [
              claimTargetScratchCommand(args.target, scratchId),
              prepareScratchCommand(args.target, scratchId),
              buildChunkedArchiveCommand(
                args.target,
                scratchId,
                args.key,
                false,
                args.chunkedLimits,
              ),
              heartbeatTargetScratchCommand(args.target, scratchId),
            ].join("\n");
        const packed = parseChunkedPackOutput(
          scratchClaimed
            ? await runOwnedLockedCommand(
                args.session,
                args.target,
                packCmd,
                "Turn state chunked archive creation",
              )
            : await runLockedCommand(
                args.session,
                args.target,
                packCmd,
                "Turn state chunked archive creation",
              ),
        );
        scratchClaimed = true;
        if (packed.kind === "fallback") {
          step(`chunkedFallback:${packed.fallbackReason}`);
        } else {
          stats = packed.stats;
          step(`archiveBuilt:${packed.sizeBytes}`);
          if (packed.stats) {
            step(`reusedBytes:${packed.stats.reusedBytes}`);
            step(`newBytes:${packed.stats.newBytes}`);
          }
          expected = {
            kind: args.target.kind,
            format: TURN_STATE_CHUNKED_OBJECT_FORMAT,
            key: args.key,
            sizeBytes: packed.sizeBytes,
            sha256: packed.sha256,
            referencedKeys: packed.referencedKeys,
            treeDigest: packed.treeDigest,
            target: args.target,
          };
        }
      }

      if (!expected) {
        const digest = parseArchiveDigest(
          scratchClaimed
            ? await runOwnedLockedCommand(
                args.session,
                args.target,
                [
                  heartbeatTargetScratchCommand(args.target, scratchId),
                  `/usr/bin/rm -f -- ${archivePath}`,
                  buildArchiveCommand(args.target, scratchId),
                  heartbeatTargetScratchCommand(args.target, scratchId),
                ].join("\n"),
                "Turn state archive creation",
              )
            : await runLockedCommand(
                args.session,
                args.target,
                [
                  claimTargetScratchCommand(args.target, scratchId),
                  prepareScratchCommand(args.target, scratchId),
                  buildArchiveCommand(args.target, scratchId),
                  heartbeatTargetScratchCommand(args.target, scratchId),
                ].join("\n"),
                "Turn state archive creation",
              ),
        );
        step(`archiveBuilt:${digest.sizeBytes}`);
        expected = {
          kind: args.target.kind,
          format: TURN_STATE_OBJECT_FORMAT,
          key: args.key,
          sizeBytes: digest.sizeBytes,
          sha256: digest.sha256,
          target: args.target,
        };
      }

      // Cloud Builder pins Sandbox to RPC. `encoding: "none"` is the raw-byte
      // RPC path; unlike readFileStream(), it is not an SSE/base64 envelope.
      const file = await args.session.readFile(archivePath, {
        encoding: "none",
      });
      if (
        file.success !== true ||
        file.size !== expected.sizeBytes ||
        !file.content ||
        typeof file.content.getReader !== "function"
      ) {
        await cancelReadableStream(
          (file as Partial<{ content: ReadableStream }>).content,
        );
        throw new Error("Turn state archive sandbox stream is invalid.");
      }
      // R2 needs a known-length stream for multi-gigabyte uploads. It also makes
      // truncation/overrun fail before the checksum-bound object can be accepted.
      const fixed = new FixedLengthStream(expected.sizeBytes);
      const transfer = boundedArchivePipe(file.content, fixed.writable);
      let putResult: R2Object | null;
      try {
        const put = args.bucket.put(args.key, fixed.readable, {
          onlyIf: { etagDoesNotMatch: "*" },
          httpMetadata: {
            contentType: turnStateArchiveContentType(expected.format),
          },
          customMetadata: exactMetadata(expected),
          sha256: hexToArrayBuffer(expected.sha256),
        });
        void put.catch(() => undefined);
        putResult = await Promise.race([
          put,
          transfer.failed,
          transfer.deadline,
        ]);
        if (putResult === null) {
          await cancelBoundedArchivePipe(fixed, transfer);
        } else {
          await Promise.race([transfer.completed, transfer.deadline]);
          transfer.finish();
        }
        step("put");
      } catch (error) {
        await cancelBoundedArchivePipe(fixed, transfer);
        const recovered = await reusableStoredArchive(args.bucket, expected);
        if (recovered) {
          return { archive: recovered, replayed: true, ...(stats ? { stats } : {}) };
        }
        throw error;
      }

      if (putResult) {
        // R2 answers a put only once the object is durable and readable. The
        // owner checks the stored object again before it records the upload.
        assertStoredObject(putResult, expected);
        step("verified");
        return {
          archive: asDescriptor(expected, putResult),
          replayed: false,
          ...(stats ? { stats } : {}),
        };
      }
      const verified = await reusableStoredArchive(args.bucket, expected);
      if (!verified) {
        throw new Error("Turn state archive upload lost its conditional race.");
      }
      step("verified");
      return {
        archive: verified,
        replayed: true,
        ...(stats ? { stats } : {}),
      };
    },
  );
};

const objectBody = (stored: R2ObjectBody | R2Object): ReadableStream => {
  const body = (stored as Partial<R2ObjectBody>).body;
  if (!body || typeof body.getReader !== "function") {
    throw new Error("Turn state archive conditional read was not satisfied.");
  }
  return body;
};

const cancelObjectBody = async (
  stored: R2ObjectBody | R2Object,
): Promise<void> => {
  await cancelReadableStream((stored as Partial<R2ObjectBody>).body);
};

export const restoreTurnStateArchive = async (args: {
  session: TurnStateArchiveSession;
  bucket: Pick<R2Bucket, "head" | "get">;
  archive: TurnStateArchive;
  target: TurnStateArchiveTarget;
}): Promise<"current" | "restored"> => {
  assertArchiveDescriptor(args.archive);
  if (args.archive.kind !== args.target.kind) {
    throw new Error("Turn state archive target kind does not match.");
  }
  const scratchId = newScratchId();
  const { archivePath } = scratchPaths(args.target, scratchId);

  if (args.archive.format === TURN_STATE_CHUNKED_OBJECT_FORMAT) {
    if (args.archive.treeDigest) {
      const onDiskDigest = await runOwnedLockedCommand(
        args.session,
        args.target,
        [
          prepareScratchCommand(args.target, scratchId),
          currentChunkedTreeDigestCommand(args.target, scratchId),
        ].join("\n"),
        "Turn state chunked archive current tree digest",
      )
        .then((stdout) => {
          if (/STELLA_ARCHIVE_ABSENT=1/u.test(stdout)) return null;
          const match = /^STELLA_TREE_DIGEST=([0-9a-f]{64})$/mu.exec(stdout);
          return match ? match[1]! : null;
        })
        .catch(() => null);
      if (onDiskDigest && onDiskDigest === args.archive.treeDigest) {
        return "current";
      }
    }
    return await withScratchCleanup(
      args.session,
      args.target,
      scratchId,
      async () => {
        await runLockedCommand(
          args.session,
          args.target,
          [
            claimTargetScratchCommand(args.target, scratchId),
            prepareScratchCommand(args.target, scratchId),
          ].join("\n"),
          "Turn state archive scratch preparation",
        );
        const expected: ArchiveExpectation = {
          ...args.archive,
          target: args.target,
        };
        const head = await args.bucket.head(args.archive.key);
        if (!head) throw new Error("Turn state archive object is missing.");
        assertStoredObject(head, expected, args.archive.etag);

        const { manifest, manifestGz } = await readChunkedManifestFromR2(
          args.bucket,
          args.archive,
        );
        if (
          args.archive.treeDigest &&
          manifest.treeDigest !== args.archive.treeDigest
        ) {
          throw new Error("Chunked turn state manifest treeDigest mismatch.");
        }
        await runOwnedLockedCommand(
          args.session,
          args.target,
          heartbeatTargetScratchCommand(args.target, scratchId),
          "Turn state archive claim heartbeat",
        );

        const { stream: bundleStream, totalBytes } =
          await createRestoreBundleStream({
            bucket: args.bucket,
            archive: args.archive,
            manifest,
            manifestGz,
          });
        const fixed = new FixedLengthStream(totalBytes);
        const transfer = boundedArchivePipe(bundleStream, fixed.writable);
        let writeResult: { success: boolean };
        try {
          const write = args.session.writeFile(archivePath, fixed.readable);
          void write.catch(() => undefined);
          writeResult = await Promise.race([
            write,
            transfer.failed,
            transfer.deadline,
          ]);
          if (!writeResult.success) {
            throw new Error("Turn state archive sandbox write was incomplete.");
          }
          await Promise.race([transfer.completed, transfer.deadline]);
          transfer.finish();
        } catch (error) {
          await cancelBoundedArchivePipe(fixed, transfer);
          throw error;
        }
        await runOwnedLockedCommand(
          args.session,
          args.target,
          [
            heartbeatTargetScratchCommand(args.target, scratchId),
            extractChunkedArchiveCommand(args.target, scratchId),
            swapRestoredTargetCommand(args.target, scratchId),
          ].join("\n"),
          "Turn state chunked archive target swap",
        );
        return "restored" as const;
      },
    );
  }

  const onDisk = await runOwnedLockedCommand(
    args.session,
    args.target,
    [
      prepareScratchCommand(args.target, scratchId),
      currentTargetDigestCommand(args.target, scratchId),
    ].join("\n"),
    "Turn state archive current tree digest",
  )
    .then((stdout) =>
      /STELLA_ARCHIVE_ABSENT=1/u.test(stdout) ? null : parseArchiveDigest(stdout),
    )
    .catch(() => null);
  if (
    onDisk &&
    onDisk.sizeBytes === args.archive.sizeBytes &&
    onDisk.sha256 === args.archive.sha256
  ) {
    return "current";
  }
  return await withScratchCleanup(args.session, args.target, scratchId, async () => {
    await runLockedCommand(
      args.session,
      args.target,
      [
        claimTargetScratchCommand(args.target, scratchId),
        prepareScratchCommand(args.target, scratchId),
      ].join("\n"),
      "Turn state archive scratch preparation",
    );
    const expected: ArchiveExpectation = {
      ...args.archive,
      target: args.target,
    };
    const head = await args.bucket.head(args.archive.key);
    if (!head) throw new Error("Turn state archive object is missing.");
    assertStoredObject(head, expected, args.archive.etag);

    const stored = await args.bucket.get(args.archive.key, {
      onlyIf: { etagMatches: args.archive.etag },
    });
    if (!stored) throw new Error("Turn state archive object is missing.");
    try {
      assertStoredObject(stored, expected, args.archive.etag);
    } catch (error) {
      await cancelObjectBody(stored);
      throw error;
    }
    try {
      await runOwnedLockedCommand(
        args.session,
        args.target,
        heartbeatTargetScratchCommand(args.target, scratchId),
        "Turn state archive claim heartbeat",
      );
    } catch (error) {
      await cancelObjectBody(stored);
      throw error;
    }
    const fixed = new FixedLengthStream(args.archive.sizeBytes);
    const transfer = boundedArchivePipe(
      objectBody(stored) as ReadableStream<Uint8Array>,
      fixed.writable,
    );
    let writeResult: { success: boolean };
    try {
      const write = args.session.writeFile(archivePath, fixed.readable);
      void write.catch(() => undefined);
      writeResult = await Promise.race([
        write,
        transfer.failed,
        transfer.deadline,
      ]);
      if (!writeResult.success) {
        throw new Error("Turn state archive sandbox write was incomplete.");
      }
      await Promise.race([transfer.completed, transfer.deadline]);
      transfer.finish();
    } catch (error) {
      await cancelBoundedArchivePipe(fixed, transfer);
      throw error;
    }
    await runOwnedLockedCommand(
      args.session,
      args.target,
      heartbeatTargetScratchCommand(args.target, scratchId),
      "Turn state archive claim heartbeat",
    );

    const downloaded = parseArchiveDigest(
      await runCommand(
        args.session,
        verifyDownloadedArchiveCommand(args.target, scratchId),
        "Turn state archive download verification",
      ),
    );
    if (
      downloaded.sizeBytes !== args.archive.sizeBytes ||
      downloaded.sha256 !== args.archive.sha256
    ) {
      throw new Error("Turn state archive downloaded bytes failed integrity.");
    }
    await runOwnedLockedCommand(
      args.session,
      args.target,
      [
        heartbeatTargetScratchCommand(args.target, scratchId),
        extractArchiveCommand(args.target, scratchId),
        swapRestoredTargetCommand(args.target, scratchId),
      ].join("\n"),
      "Turn state archive target swap",
    );
    return "restored" as const;
  });
};
