import { readBoundedResponseBytes } from "./bounded-body.js";
import { withInfrastructureDeadline } from "./build-session/shared/keys.js";
import { BACKGROUND_HOLD_MAX_MS } from "./code-wake-capability.js";
import { MOUNT_SAVES_SCRIPT, SANDBOX_SAVES_HOST } from "./sandbox-saves.js";
import { MOUNT_DRIVE_VIEW_SCRIPT } from "./sandbox-drive-view.js";
import { CLOUD_CLAUDE_ACCOUNTS_ROOT } from "@stella/contracts/cloud-native-state";
import { Cause, Effect, Exit, Option } from "effect";
import {
  CAP_RENEW_EVERY_MS,
  admitContainerStart,
  containerCapsEnabled,
  renewContainerLease,
  settleContainer,
} from "./container-cap.js";
import {
  DirectoryBackup,
  Files,
  SandboxBackupError,
  SandboxFileError,
} from "@cloudflare/sandbox";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { appBuildEgress, generalAgentEgress } from "./sandbox-egress-policy.js";
import {
  DEPENDENCY_BACKUP_DIR,
  DEPENDENCY_BACKUP_EXCLUDES,
  DEPENDENCY_BACKUP_MAX_BYTES,
  DEPENDENCY_FOREIGN_LIMIT,
  DEPENDENCY_PLACE_TOOL_HOME_SCRIPT,
  DEPENDENCY_PROBE_SCRIPT,
  DEPENDENCY_RESTORE_ROOT,
  DEPENDENCY_TRANSFER_TIMEOUT_MS,
  dependencyBackupPrefix,
  dependencyExcludeForPath,
  parseDependencyProbe,
  type StoredDependencyBackup,
} from "./sandbox-dependencies.js";
import {
  SANDBOX_CODE_HOST,
  SANDBOX_CODE_INSTALL,
  parseSandboxCodeInstall,
  sandboxCode,
  sandboxCodeAssetPath,
  sandboxCodeUrl,
  type SandboxCodeInstall,
} from "./sandbox-code.js";
import type { Env } from "./build-session/shared/env.js";
import type { ContainerSnapshot } from "./world-store.js";
import { diskClass, INSTANCE_SIZES, INSTANCE_TIERS, type InstanceSize } from "./instance-size.js";
import {
  CPU_READ_COMMAND,
  METER_SETTLE_EVERY_MS,
  METER_TICK_MS,
  containerBudgetError,
  containerHold,
  advancedMeter,
  chargeRequest,
  journalCharge,
  meterNeverStarted,
  meterReservationId,
  parseCpuUsec,
  refusalMessage,
  type ContainerMeter,
  type MeterCharge,
} from "./container-meter.js";
import { ownerGateStub, releasingStub } from "./rpc-release.js";
import { SANDBOX_STOPPING_PATHNAME, sandboxEntrypoint, sandboxStopAnswerText, type SandboxStopAnswer } from "./sandbox-stop-notice.js";
import { agentGoneBeforeSaveNote, unsavedWorkspaceNote } from "./workspace-save-note.js";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { stoppedBackgroundWorkText } from "@stella/executor-cloud/code-wake-protocol";
import { builderServiceSecret } from "./secret-rotation.js";
import { issueWorldCapability, WORLD_CAPABILITY_TTL_MS } from "./world-capability.js";
import type { CostOutcome } from "@stella/contracts/billing-tariffs";

export type SandboxInstanceSize = InstanceSize;

export type SandboxEgressPolicy = {
  kind: "slack";
  team: string;
  repo?: string;
  internet: boolean;
};
export type SandboxWorkloadKind = "world" | "app-build";

export type SandboxBoot = {
  size: SandboxInstanceSize;
  workload: SandboxWorkloadKind;
  idleTimeoutMs?: number;
  world?: string;
  owner?: string;
  spare?: true;
  minimumSize?: SandboxInstanceSize;
};

export type SandboxExecRequest = {
  saving?: boolean;
  command: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
};

export type SandboxExecResult = {
  success: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type SandboxProcessStatus =
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "killed"
  | "error";

export type SandboxProcessInfo = {
  id: string;
  status: SandboxProcessStatus;
  exitCode?: number;
};

export type SandboxSessionConfig = {
  saveTarget?: ContainerMeter["saveTarget"];
  id: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  commandTimeoutMs?: number;
  generation?: number;
};

export type SandboxReleaseOptions = {
  warm?: boolean;
  warmMs?: number;
  snapshot?: boolean;
  sessionId?: string;
  background?: SandboxBackgroundHold;
  unsaved?: SandboxUnsavedHold;
  saved?: boolean;
  /**
   * The turn ended without its executor's own save (crash, watchdog, lost session): stop what is left of the agent,
   * save at once, and hold the container (as for unsaved) only if that save fails. Ignored by older sandboxes.
   */
  stopAgent?: boolean;
  /** With stopAgent: when the turn began, so its changes since then are the ones that may be missing. */
  agentStartedAt?: number;
};

export type SandboxUnsavedHold = {
  ownerId: string;
  ownerGeneration: string;
  threadId: string;
  sandboxId: string;
  holder: string;
  worldName: string;
  view: string;
  turnId: string;
  attemptGeneration: number;
  worldError?: string;
  driveError?: string;
  conversationId?: string;
};

type StoredUnsavedHold = SandboxUnsavedHold & {
  backgroundSave?: number;
  since: number;
  until: number;
  checkAt: number;
  attempts: number;
  generation: number;
  snapshotAttempts?: number;
};

type StoredUnsavedSnapshot = ContainerSnapshot & { hold: StoredUnsavedHold };

/** The running container was told to stop at `at`, and last asked what was left at `seenAt`. */
type StopNotice = { at: number; seenAt: number; saves: number; outcome?: "saved" | "kept in a disk copy" | "failed" };

export type SandboxBackgroundHold = {
  save?: Pick<SandboxUnsavedHold, "worldName" | "view" | "turnId" | "attemptGeneration" | "conversationId">;
  ownerId: string;
  ownerGeneration: string;
  threadId: string;
  sandboxId: string;
  holder: string;
  commands: string[];
  restartEventId: string;
  incarnation: string;
  revision: number;
};

type StoredBackgroundHold = SandboxBackgroundHold & { since: number; until: number; checkAt: number };

type BackgroundSettlement = { threadId: string; incarnation: string; revision: number };

export type SandboxPrepareFilesRequest = {
  removePaths?: string[];
  dirs?: Array<{ path: string; mode?: string; owner?: string }>;
  files?: Array<{ path: string; content: string; mode?: string; onlyIfChanged?: boolean }>;
  clearKeeperThread?: boolean;
};

export type SandboxNormalizeWorkspace = {
  root: string;
  command: string;
};

export type SandboxSessionHints = {
  worldMaterialized: boolean;
  skillsDigest: string | null;
  keeperThreadId: string | null;
};

export type SandboxPortFetchRequest = {
  stream?: boolean;
  processId?: string;
  saving?: boolean;
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
};

export type SandboxPortFetchResponse = {
  body?: ReadableStream<Uint8Array>;
  notDispatched?: true;
  ok: boolean;
  status: number;
  text: string;
};

export type SandboxState = {
  status: "running" | "stopped";
  size?: SandboxInstanceSize;
};

export type SandboxStopDaemonRequest = {
  daemonPidPath: string;
  daemonDirectory: string;
  daemonProcessId?: string;
  timeoutMs?: number;
};


const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const MAX_IDLE_TIMEOUT_MS = 6 * 60 * 60_000;
const READY_DEADLINE_MS = 120_000;
const SNAPSHOT_RESTORE_DEADLINE_MS = 5_000;

const ABANDONED_CONFIGURE_WAIT_MS = 30_000;

class SnapshotRestoreTimeoutError extends Error {
  constructor(elapsedMs: number) {
    super(`Snapshot restore exceeded ${elapsedMs}ms.`);
    this.name = "SnapshotRestoreTimeoutError";
  }
}

const settleAll = async (registrations: Promise<unknown>[]): Promise<void> => {
  const results = await Promise.allSettled(registrations);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
};

const raceWithDeadline = async <T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  onTimeout: () => T | Promise<T>,
): Promise<T> => {
  const exit = await Effect.runPromiseExit(
    Effect.tryPromise({
      try: (signal) => work(signal),
      catch: (error) => error,
    }).pipe(Effect.timeoutOption(ms)),
  );
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  if (Option.isNone(exit.value)) return await onTimeout();
  return exit.value.value;
};

class ConfigureAbandonedError extends Error {
  constructor() {
    super("The sandbox's container was replaced while it was being configured.");
    this.name = "ConfigureAbandonedError";
  }
}
const SESSION_PREFIX = "session:";
const PROCESS_ROOT = "/run/stella-processes";
const WORLD_KEY = "world";
const OWNER_KEY = "billTo";
const METER_KEY = "meter";
type ClosingMeter = { meter: ContainerMeter; until: number; cpuUsec?: number; outcome: CostOutcome };
const METER_CLOSING_KEY = "meterClosing";
const METER_DUE_KEY = "meterDueAt";
const LAST_ACTIVE_KEY = "lastActiveAt";
const CAP_LEASE_KEY = "capLease";
const SLOW_BOOT_LOG_MS = 30_000;
const CAP_DUE_KEY = "capDueAt";
const BUDGET_STOP_KEY = "budgetStop";
const BUDGET_SNAPSHOT_KEY = "budgetSnapshot";
const BUDGET_SAVE_MS = 120_000;
const LAST_ACTIVE_WRITE_EVERY_MS = 15_000;
const RELEASE_DUE_KEY = "releaseDueAt";
const STOP_PENDING_KEY = "stopPending";
const DEPENDENCY_BASELINE_KEY = "dependencyBaseline";
const SPARE_KEY = "spare";
const ADOPTING_KEY = "adopting";
const ADOPTING_HOLD_KEY = "adoptingHold";
const BOOT_INCOMPLETE_KEY = "bootIncomplete";
const STOP_DUE_KEY = "stopDueAt";
const STOP_GENERATION_KEY = "stopGeneration";
const SESSION_GENERATION_KEY = "sessionGeneration";
const RELEASE_ATTEMPTS_KEY = "releaseAttempts";
const STOP_ATTEMPTS_KEY = "stopAttempts";
const RELEASE_STEP_RETRY_MS = [30_000, 2 * 60_000, 5 * 60_000] as const;
const RELEASE_DELAY_MS = 2_000;
const WARM_WINDOW_MS = 45_000;
const BACKGROUND_HOLD_KEY = "backgroundHold";
const BACKGROUND_SETTLED_KEY = "backgroundSettled";
const BACKGROUND_HOLD_CHECK_MS = 5 * 60_000;
const BACKGROUND_HOLD_RETRY_MS = 60_000;
const UNSAVED_HOLD_KEY = "unsavedHold";
const STOP_NOTICE_KEY = "stopNotice";
const CONTAINER_START_KEY = "containerStart";
const UNSAVED_SNAPSHOT_KEY = "unsavedSnapshot";
const UNSAVED_HOLD_MAX_MS = 2 * 60 * 60_000;
const UNSAVED_RETRY_MS = [60_000, 2 * 60_000, 5 * 60_000] as const;
const UNSAVED_SNAPSHOT_ATTEMPTS = 3;
const UNSAVED_SAVE_TIMEOUT_MS = 10 * 60_000;
const UNSAVED_RESTORE_DEADLINE_MS = 3 * 60_000;
const AGENT_STOP_SAVE_TIMEOUT_MS = 90_000;
// Drive changes not yet written back (drive-view.ts DRIVE_VIEW_FILES).
const DRIVE_VIEW_PENDING = "/workspace/.stella-drive/files";
// Kills every process left of a stopped agent: anything run as the tool user (stella-tools, 42424: Claude's commands
// and background work), the executor itself and the thread's code keeper, then confirms none is left. The bracketed
// patterns keep this script's own command line from matching. Prints drive-pending when Drive changes wait unsaved.
const STOP_AGENT_SCRIPT = `alive() {
  for pid in $( { pgrep -u 42424; pgrep -f -- '--agent-tur[n]'; pgrep -f 'code-keepe[r][.]ts'; } 2>/dev/null | sort -u); do
    [ "$pid" = "$$" ] && continue
    st=$(ps -o stat= -p "$pid" 2>/dev/null) || continue
    case "$st" in Z*) continue ;; esac
    echo "$pid"
  done
}
command -v pgrep >/dev/null 2>&1 || { echo "pgrep is missing"; exit 2; }
i=0
while [ "$i" -lt 25 ]; do
  pids=$(alive)
  [ -z "$pids" ] && break
  kill -KILL $pids 2>/dev/null
  sleep 0.2
  i=$((i + 1))
done
[ -n "$(find "$1" -type f -print -quit 2>/dev/null)" ] && echo drive-pending
pids=$(alive)
if [ -n "$pids" ]; then echo "still running: $(echo $pids | cut -c1-200)"; exit 1; fi
exit 0`;
type AgentStopSave = { stopped: boolean; superseded?: true; detail?: string; worldError?: string; driveError?: string };
const CODE_KEEPER_CONTROL = "/opt/stella/bin/stella-executor";
const DEFAULT_CWD = "/workspace";
const EGRESS_KEY = "egress";
const BOOTED_EGRESS_KEY = "bootedEgress";
const RUNTIME_HINTS_KEY = "runtimeHints";
const NORMALIZED_ROOTS_KEY = "normalizedRoots";
const MATERIALIZED_WORLD_KEY = "materializedWorld";
const MATERIALIZED_SKILLS_KEY = "materializedSkillsDigest";
const KEEPER_THREAD_KEY = "claudeKeeperThreadId";
const STARTED_PROCESSES_MAX = 256;
const JUST_STARTED_PROCESS_GRACE_MS = 5_000;
const ALARM_COALESCE_WINDOW_MS = 2_000;
const PREPARE_FILES_INLINE_MAX_CHARS = 84_000;

type RuntimeHints = {
  normalizedRoots?: string[];
  materializedWorld?: string | null;
  materializedSkillsDigest?: string | null;
  keeperThreadId?: string | null;
  startedProcesses?: string[] | null;
  codeBundle?: string | null;
};

const utf8ToBase64 = (value: string): string => {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
};
const CONTAINERS_CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const TRUST_CONTAINERS_CA = `for i in $(seq 1 50); do [ -s ${CONTAINERS_CA} ] && break; sleep 0.1; done
[ -s ${CONTAINERS_CA} ] || { echo "The container has no interception CA." >&2; exit 1; }
cp ${CONTAINERS_CA} /usr/local/share/ca-certificates/stella-egress.crt
update-ca-certificates >/dev/null 2>&1`;

const BASE_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: "/root",
  LANG: "C.UTF-8",
  DEBIAN_FRONTEND: "noninteractive",
});

const SIGNALS: Record<string, string> = {
  SIGKILL: "KILL",
  SIGTERM: "TERM",
  SIGINT: "INT",
  SIGHUP: "HUP",
};

const resolvedIdleTimeoutMs = (boot: SandboxBoot): number =>
  Math.min(
    MAX_IDLE_TIMEOUT_MS,
    boot.idleTimeoutMs && boot.idleTimeoutMs > 0
      ? boot.idleTimeoutMs
      : DEFAULT_IDLE_TIMEOUT_MS,
  );

const RUN_SCRIPT = `dir=$1; shift
mkdir -p -m 0700 -- "$(dirname "$dir")" "$dir"
chmod 700 "$(dirname "$dir")" "$dir"
(umask 077; : >"$dir/stdout.log"; : >"$dir/stderr.log")
setsid -w bash -c '(umask 077; echo "$$" >"$0/pid"); exec "$@"' "$dir" "$@" >"$dir/stdout.log" 2>"$dir/stderr.log"
rc=$?
(umask 077; echo "$rc" >"$dir/exit-code.tmp" && mv "$dir/exit-code.tmp" "$dir/exit-code")`;

const PREPARE_PROCESS_SCRIPT = `dir=$1
if [ -d "$dir" ]; then
  if [ ! -e "$dir/exit-code" ]; then
    if [ ! -e "$dir/pid" ]; then echo running; exit 0; fi
    if kill -0 "$(cat "$dir/pid")" 2>/dev/null; then echo running; exit 0; fi
  fi
  rm -rf -- "$dir"
fi
mkdir -p -m 0700 -- "$(dirname "$dir")" "$dir"
echo ready`;

const STATUS_SCRIPT = `dir=$1
[ -d "$dir" ] || { echo missing; exit 0; }
if [ -e "$dir/exit-code" ]; then echo "exited $(cat "$dir/exit-code")"
elif [ -e "$dir/killed" ] && [ -e "$dir/pid" ] && ! kill -0 "$(cat "$dir/pid")" 2>/dev/null; then echo killed
elif [ ! -e "$dir/pid" ]; then echo starting
elif kill -0 "$(cat "$dir/pid")" 2>/dev/null; then echo "running $(cat "$dir/pid")"
elif [ -e "$dir/exit-code" ]; then echo "exited $(cat "$dir/exit-code")"
else echo lost
fi`;

const WAIT_FOR_EXIT_SCRIPT = `dir=$1
i=0
while [ ! -e "$dir/exit-code" ]; do
  if [ -e "$dir/pid" ] && ! kill -0 "$(cat "$dir/pid")" 2>/dev/null && [ ! -e "$dir/exit-code" ]; then echo lost; exit 0; fi
  if [ "$i" -lt 25 ]; then sleep 0.02; i=$((i + 1)); else sleep 0.1; fi
done
cat "$dir/exit-code"`;

const KILL_SCRIPT = `dir=$1; signal=$2
[ -e "$dir/pid" ] || exit 3
pid=$(cat "$dir/pid")
kill -0 "$pid" 2>/dev/null || exit 3
: >"$dir/killed"
kill -s "$signal" -- "-$pid" 2>/dev/null || kill -s "$signal" "$pid"`;

const STOP_DAEMON_SCRIPT = `pidfile=$1; dir=$2; pdir=$3
if [ -f "$pidfile" ]; then
  pgid=$(jq -r 'if type=="object" and (.pid|type)=="number" and (.pgid|type)=="number" and .pid == .pgid and (.pid|floor) == .pid and .pid > 1 then .pgid else empty end' "$pidfile" 2>/dev/null || true)
  if [ -n "$pgid" ]; then
    kill -TERM -- "-$pgid" 2>/dev/null || true
    i=0
    while [ "$i" -lt 20 ] && kill -0 -- "-$pgid" 2>/dev/null; do
      ps -o stat= -g "$pgid" 2>/dev/null | grep -qv "^[[:space:]]*Z" || break
      sleep 0.025
      i=$((i + 1))
    done
    if kill -0 -- "-$pgid" 2>/dev/null && ps -o stat= -g "$pgid" 2>/dev/null | grep -qv "^[[:space:]]*Z"; then
      kill -KILL -- "-$pgid" 2>/dev/null || true
    fi
  fi
fi
if [ -n "$pdir" ] && [ -e "$pdir/pid" ]; then
  ppid=$(cat "$pdir/pid" 2>/dev/null || true)
  if [ -n "$ppid" ] && kill -0 "$ppid" 2>/dev/null; then
    : >"$pdir/killed"
    kill -s KILL -- "-$ppid" 2>/dev/null || kill -s KILL "$ppid" 2>/dev/null || true
  fi
fi
rm -rf -- "$dir"`;

const decoder = new TextDecoder();

const cleanEnv = (
  ...layers: Array<Record<string, string | undefined> | undefined>
): Record<string, string> => {
  const merged: Record<string, string> = {};
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer ?? {})) {
      if (value === undefined) delete merged[key];
      else merged[key] = value;
    }
  }
  return merged;
};

const timeoutArgv = (timeoutMs: number | undefined): string[] =>
  typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? ["timeout", "-k", "5", `${Math.max(1, Math.ceil(timeoutMs / 1_000))}s`]
    : [];

const processDirectory = (id: string): string => {
  if (!/^[A-Za-z0-9._-]{1,128}$/u.test(id)) {
    throw new TypeError(`Invalid sandbox process id: ${id}`);
  }
  return `${PROCESS_ROOT}/${id}`;
};

const statusFromLine = (
  id: string,
  line: string,
): SandboxProcessInfo | null => {
  const [state, value] = line.trim().split(" ");
  switch (state) {
    case "missing":
      return null;
    case "starting":
      return { id, status: "starting" };
    case "running":
      return { id, status: "running" };
    case "killed":
      return { id, status: "killed", exitCode: 137 };
    case "exited": {
      const exitCode = Number(value);
      if (!Number.isSafeInteger(exitCode)) return { id, status: "error" };
      return {
        id,
        status:
          exitCode === 0 ? "completed" : exitCode > 128 ? "killed" : "failed",
        exitCode,
      };
    }
    default:
      return { id, status: "error" };
  }
};

const base64ToBytes = (value: string): Uint8Array =>
  Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
};

type EgressProps = {
  containerId: string;
  policy: "general" | "sealed" | "slack";
  team?: string;
  repo?: string;
};

export class SandboxEgress extends WorkerEntrypoint<Env, EgressProps> {
  async fetch(request: Request): Promise<Response> {
    const { containerId, policy, team, repo } = this.ctx.props;
    if (policy === "slack" && team) {
      const { slackEgress } = await import("./slack/environment.js");
      return await slackEgress(request, this.env as unknown as Cloudflare.Env, {
        containerId,
        team,
        repo: repo ?? "",
        loopback: (forwarded) => this.ctx.exports.default.fetch(forwarded),
        general: (forwarded) => generalAgentEgress(forwarded, this.env, { containerId }),
      });
    }
    return policy === "sealed"
      ? await appBuildEgress(request)
      : await generalAgentEgress(request, this.env, { containerId });
  }
}

export class SandboxCode extends WorkerEntrypoint<Env, { sha256: string; containerId?: string }> {
  async fetch(request: Request): Promise<Response> {
    const { sha256, containerId } = this.ctx.props;
    const { pathname, searchParams } = new URL(request.url);
    if (request.method === "POST" && pathname === SANDBOX_STOPPING_PATHNAME && containerId) {
      const sandbox = releasingStub(this.env.Sandbox.get(this.env.Sandbox.idFromString(containerId)));
      return new Response(sandboxStopAnswerText(await sandbox.stopping(searchParams.get("start") ?? "")));
    }
    if (
      (request.method !== "GET" && request.method !== "HEAD") ||
      pathname !== `/${sha256}.tar.gz`
    ) {
      return new Response("Not found.\n", { status: 404 });
    }
    if (sha256 !== sandboxCode().sha256) {
      return new Response(
        `This deployment serves code bundle ${sandboxCode().sha256}, not ${sha256}.\n`,
        { status: 410 },
      );
    }
    const asset = await this.env.ASSETS.fetch(
      new URL(sandboxCodeAssetPath(sha256), "https://assets.invalid"),
      { method: request.method },
    );
    if (!asset.ok || (request.method === "GET" && !asset.body)) {
      return new Response(
        `This deployment has no code bundle ${sha256} (${asset.status}).\n`,
        { status: 502 },
      );
    }
    const headers = new Headers({ "content-type": "application/octet-stream" });
    const contentLength = asset.headers.get("content-length");
    if (contentLength) headers.set("content-length", contentLength);
    return new Response(request.method === "HEAD" ? null : asset.body, { headers });
  }
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const seconds = (from: number, to: number): number => Math.round((to - from) / 100) / 10;

/**
 * SandboxCode's 410 as curl reports it from the container. Right after a deploy the container already reaches the newer
 * version, while `#codeSuperseded`, asked from an object still on the older one, may be answered by that older one.
 */
const CODE_GONE = /requested URL returned error: 410\b/u;

type DependencyBaseline = Pick<StoredDependencyBackup, "mark" | "fingerprint">;

class WorkSlot {
  #held: Promise<void> | null = null;

  get current(): Promise<void> | null {
    return this.#held;
  }

  hold(work: Promise<void>): Promise<void> {
    const held = work.finally(() => {
      if (this.#held === held) this.#held = null;
    });
    this.#held = held;
    return held;
  }

  async settled(): Promise<void> {
    await this.#held?.catch(() => undefined);
  }

  async drained(): Promise<void> {
    for (let held = this.#held; held; held = this.#held) await held.catch(() => undefined);
  }
}

export class Sandbox extends DurableObject<Env> {
  readonly #booting = new WorkSlot();
  #bootPhase = "idle";
  readonly #spareBoots = new WeakSet<Promise<void>>();
  readonly #stopping = new WorkSlot();
  // Killing what is left of an agent whose turn ended without saving; a new session waits for it (putSession).
  readonly #agentStop = new WorkSlot();
  // A turn's release, which saves or holds what its agent left; the container is not replaced under it.
  readonly #releasing = new WorkSlot();
  #stopNotice?: Promise<SandboxStopAnswer>;
  #files?: Files;
  #dependencies?: { world: string; backups: DirectoryBackup };
  #inflight = 0;
  #lastActiveAt: number;
  #lastActiveWritten = 0;
  #normalizedRoots = new Set<string>();
  #materializedWorld: string | null = null;
  #materializedSkillsDigest: string | null = null;
  #keeperThreadId: string | null = null;
  #codeBundle: string | null = null;
  #startedProcesses: Set<string> | null = null;
  #startingProcesses = new Set<string>();
  #justStartedProcesses = new Map<string, number>();
  #armedAlarm: number | null | undefined = undefined;
  #configureAttempt = 0;
  #unsettledConfigure: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const kv = ctx.storage.kv;
    const lastActive = kv.get<number>(LAST_ACTIVE_KEY);
    this.#lastActiveAt = lastActive === undefined ? Date.now() : lastActive + LAST_ACTIVE_WRITE_EVERY_MS;
    if (ctx.container?.running) {
      const packed = kv.get<RuntimeHints>(RUNTIME_HINTS_KEY);
      if (packed !== undefined) {
        if (Array.isArray(packed.normalizedRoots)) {
          for (const root of packed.normalizedRoots) {
            if (typeof root === "string") this.#normalizedRoots.add(root);
          }
        }
        this.#materializedWorld = typeof packed.materializedWorld === "string" ? packed.materializedWorld : null;
        this.#materializedSkillsDigest =
          typeof packed.materializedSkillsDigest === "string" ? packed.materializedSkillsDigest : null;
        this.#keeperThreadId = typeof packed.keeperThreadId === "string" ? packed.keeperThreadId : null;
        this.#codeBundle = typeof packed.codeBundle === "string" ? packed.codeBundle : null;
        if (Array.isArray(packed.startedProcesses)) {
          this.#startedProcesses = new Set(
            packed.startedProcesses.filter((id): id is string => typeof id === "string"),
          );
        }
      } else {
        const normalized = kv.get<string[]>(NORMALIZED_ROOTS_KEY);
        if (Array.isArray(normalized)) {
          for (const root of normalized) {
            if (typeof root === "string") this.#normalizedRoots.add(root);
          }
        }
        this.#materializedWorld = kv.get<string>(MATERIALIZED_WORLD_KEY) ?? null;
        this.#materializedSkillsDigest = kv.get<string>(MATERIALIZED_SKILLS_KEY) ?? null;
        this.#keeperThreadId = kv.get<string>(KEEPER_THREAD_KEY) ?? null;
      }
      const boot = kv.get<SandboxBoot>("boot");
      if (boot && !kv.get<boolean>(BOOT_INCOMPLETE_KEY)) {
        void this.#booting.hold(this.#configure(boot).catch(() => undefined));
      }
    } else {
      for (const key of [
        BOOT_INCOMPLETE_KEY,
        RUNTIME_HINTS_KEY,
        NORMALIZED_ROOTS_KEY,
        MATERIALIZED_WORLD_KEY,
        MATERIALIZED_SKILLS_KEY,
        KEEPER_THREAD_KEY,
      ]) {
        if (kv.get(key) !== undefined) kv.delete(key);
      }
    }
  }

  #saveRuntimeHints(): void {
    this.ctx.storage.kv.put(RUNTIME_HINTS_KEY, {
      normalizedRoots: [...this.#normalizedRoots],
      materializedWorld: this.#materializedWorld,
      materializedSkillsDigest: this.#materializedSkillsDigest,
      keeperThreadId: this.#keeperThreadId,
      startedProcesses: this.#startedProcesses === null ? null : [...this.#startedProcesses],
      codeBundle: this.#codeBundle,
    } satisfies RuntimeHints);
  }

  #clearRuntimeHints(): void {
    this.#normalizedRoots.clear();
    this.#materializedWorld = null;
    this.#materializedSkillsDigest = null;
    this.#keeperThreadId = null;
    this.#codeBundle = null;
    this.#startedProcesses = null;
    this.#startingProcesses.clear();
    this.#justStartedProcesses.clear();
    const kv = this.ctx.storage.kv;
    for (const key of [
      RUNTIME_HINTS_KEY,
      NORMALIZED_ROOTS_KEY,
      MATERIALIZED_WORLD_KEY,
      MATERIALIZED_SKILLS_KEY,
      KEEPER_THREAD_KEY,
    ]) {
      if (kv.get(key) !== undefined) kv.delete(key);
    }
    const notice = kv.get<StopNotice>(STOP_NOTICE_KEY);
    if (!notice) return;
    kv.delete(STOP_NOTICE_KEY);
    // How long the container is known to have lived after it was told to stop.
    this.#logStopNotice("sandbox_stop_notice_over", notice, { seconds: seconds(notice.at, notice.seenAt), saves: notice.saves });
  }

  get #container(): Container {
    const container = this.ctx.container;
    if (!container) throw new Error("The sandbox container is not configured.");
    return container;
  }

  get #fs(): Files {
    this.#files ??= new Files(this.#container);
    return this.#files;
  }

  #dependencyBackups(world: string): DirectoryBackup {
    if (this.#dependencies?.world !== world) {
      this.#dependencies = {
        world,
        backups: new DirectoryBackup(
          this.#container,
          this.ctx.exports.DirectoryBackupGateway,
          { binding: "BACKUP_BUCKET", prefix: dependencyBackupPrefix(world) },
        ),
      };
    }
    return this.#dependencies.backups;
  }

  #world(boot: SandboxBoot | undefined) {
    return boot?.world ? this.env.WORLDS.getByName(boot.world) : undefined;
  }

  #egress(boot: SandboxBoot): SandboxEgressPolicy | null {
    if (boot.workload !== "world") return null;
    return this.ctx.storage.kv.get<SandboxEgressPolicy>(EGRESS_KEY) ?? null;
  }

  async setEgress(policy: SandboxEgressPolicy | null): Promise<{ restarted: boolean }> {
    return await this.#active(async () => {
      const kv = this.ctx.storage.kv;
      if (policy) kv.put(EGRESS_KEY, policy);
      else kv.delete(EGRESS_KEY);
      await this.#booting.settled();
      if (!this.ctx.container?.running) return { restarted: false };
      const booted = kv.get<SandboxEgressPolicy>(BOOTED_EGRESS_KEY) ?? null;
      const same =
        booted === null
          ? policy === null
          : policy !== null &&
            booted.team === policy.team &&
            (booted.repo ?? "") === (policy.repo ?? "") &&
            booted.internet === policy.internet;
      if (same) return { restarted: false };
      await this.destroy({ keepSnapshot: true });
      return { restarted: true };
    });
  }

  async #configure(boot: SandboxBoot): Promise<void> {
    const container = this.#container;
    const attempt = ++this.#configureAttempt;
    const policy = boot.workload === "app-build" ? "sealed" : "general";
    // The archive's and the code bundle's hosts must be registered before the
    // catch-all, which takes every hostname registered after it.
    const specificIntercepts: Promise<unknown>[] = [];
    if (boot.world) {
      specificIntercepts.push(this.#dependencyBackups(boot.world).intercept());
    }
    if (boot.workload === "world" && boot.world) {
      specificIntercepts.push(
        container.interceptOutboundHttp(
          SANDBOX_SAVES_HOST,
          this.ctx.exports.SandboxSaves({ props: { world: boot.world } }),
        ),
      );
    }
    if (boot.workload === "world") {
      specificIntercepts.push(
        container.interceptOutboundHttp(
          SANDBOX_CODE_HOST,
          this.ctx.exports.SandboxCode({
            props: { sha256: sandboxCode().sha256, containerId: this.ctx.id.toString() },
          }),
        ),
      );
    }
    if (specificIntercepts.length > 0) await settleAll(specificIntercepts);
    // A boot that gave up while this ran has started another container. The catch-all must not reach that one ahead of
    // its own code and archive hosts: it would take them, and their requests would leave for the internet (HTTP 530).
    if (attempt !== this.#configureAttempt) throw new ConfigureAbandonedError();
    const egress =
      boot.workload === "world"
        ? (this.ctx.storage.kv.get<SandboxEgressPolicy>(BOOTED_EGRESS_KEY) ?? null)
        : null;
    const handler = this.ctx.exports.SandboxEgress({
      props: egress
        ? { containerId: this.ctx.id.toString(), policy: "slack", team: egress.team, repo: egress.repo ?? "" }
        : { containerId: this.ctx.id.toString(), policy },
    });
    await settleAll([
      ...(egress ? [container.interceptOutboundHttps("*", handler)] : []),
      container.interceptAllOutboundHttp(handler),
      container.setInactivityTimeout(resolvedIdleTimeoutMs(boot)),
    ]);
  }

  async #extendIdleTimeout(boot: SandboxBoot): Promise<void> {
    const stored = this.ctx.storage.kv.get<SandboxBoot>("boot");
    const next = resolvedIdleTimeoutMs(boot);
    const current = stored
      ? resolvedIdleTimeoutMs(stored)
      : DEFAULT_IDLE_TIMEOUT_MS;
    if (current >= next) return;
    this.ctx.storage.kv.put("boot", {
      ...(stored ?? boot),
      idleTimeoutMs: next,
    });
    await this.#container.setInactivityTimeout(next);
  }

  get #snapshotsEnabled(): boolean {
    return (this.env.SANDBOX_SNAPSHOTS as string) === "1";
  }

  async #start(
    boot: SandboxBoot,
    ensureTimings?: { openMeterMs: number; capLeaseMs: number },
    prefetched?: {
      snapshot?: Promise<ContainerSnapshot | null>;
      dependencyBackup?: Promise<StoredDependencyBackup | null>;
    },
  ): Promise<void> {
    const container = this.#container;
    this.#clearRuntimeHints();
    const image = container.images.sandbox!;
    const world = this.#world(boot);
    const sizeClass = diskClass(boot.size);
    const snapshotLookupStartedAt = Date.now();
    const unsavedSnapshot = this.ctx.storage.kv.get<StoredUnsavedSnapshot>(UNSAVED_SNAPSHOT_KEY);
    const budgetSnapshot = this.ctx.storage.kv.get<ContainerSnapshot>(BUDGET_SNAPSHOT_KEY);
    const stored: ContainerSnapshot | null =
      unsavedSnapshot ?? budgetSnapshot ??
      (this.#snapshotsEnabled && world
        ? await (prefetched?.snapshot ?? world.containerSnapshot(sizeClass, this.ctx.id.toString()).catch(() => null))
        : null);
    const snapshotLookupMs = Date.now() - snapshotLookupStartedAt;
    const dependencyBackupPromise =
      prefetched?.dependencyBackup ??
      (boot.workload === "world" && world
        ? world.dependencyBackup(sizeClass, this.ctx.id.toString()).catch(() => null)
        : Promise.resolve(null));
    // A recovery snapshot boots by ID with its own base image. Only ordinary
    // warm starts must match today's image; install today's code after restore.
    const snapshot = unsavedSnapshot ?? budgetSnapshot ?? (stored?.image === image ? stored : undefined);
    const startedAt = Date.now();
    let bootMs = 0;
    let bootDetail = { configureMs: 0, readyProbeMs: 0, readyAttempts: 0 };
    let restored = false;
    if (snapshot) {
      try {
        this.#bootPhase = "snapshot_restore";
        bootDetail = await this.#boot(
          boot,
          { containerSnapshot: { id: snapshot.id } },
          unsavedSnapshot || budgetSnapshot ? UNSAVED_RESTORE_DEADLINE_MS : undefined,
        );
        restored = true;
      } catch (error) {
        if (budgetSnapshot || unsavedSnapshot) {
          // Keep the recovery copy across transient restore errors. Expired
          // snapshots must not lock a task out of its independently saved World.
          if (!/expired|not found|does not exist|\b404\b/iu.test(errorText(error))) throw error;
          this.#meterLog("container_recovery_snapshot_expired", { snapshotId: snapshot.id });
          if (budgetSnapshot) this.ctx.storage.kv.delete(BUDGET_SNAPSHOT_KEY);
        }
        if (error instanceof SnapshotRestoreTimeoutError) {
          console.log(
            JSON.stringify({
              level: "warn",
              event: "sandbox_snapshot_restore_timed_out",
              sandbox: this.ctx.id.toString().slice(0, 12),
              ...(this.ctx.id.name ? { name: this.ctx.id.name.slice(0, 16) } : {}),
              snapshotId: snapshot.id,
              elapsedMs: Date.now() - startedAt,
            }),
          );
        } else {
          await world
            ?.forgetContainerSnapshot({ id: snapshot.id })
            .catch(() => undefined);
          console.log(
            JSON.stringify({
              level: "error",
              event: "sandbox_snapshot_restore_failed",
              message: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
    }
    this.#bootPhase = "container_boot";
    if (!restored) bootDetail = await this.#boot(boot, { image });
    this.#bootPhase = "after_boot";
    bootMs = Date.now() - startedAt;
    if (this.ctx.storage.kv.get(DEPENDENCY_BASELINE_KEY) !== undefined) {
      this.ctx.storage.kv.delete(DEPENDENCY_BASELINE_KEY);
    }
    const installing = this.#installCode(boot).then(
      (code) => ({ code }),
      (error: unknown) => ({ error }),
    );
    const depsStartedAt = Date.now();
    if (restored) {
      const [cleanup, latest] = await Promise.all([
        this.#run([
          "bash",
          "-c",
          boot.spare
            ? 'had_accounts=0; had_creds=0; [ -e "$2" ] && had_accounts=1; [ -d "$2" ] && find "$2" -name .credentials.json 2>/dev/null | grep -q . && had_creds=1; rm -rf -- "$1" "$2" && mkdir -p -m 0700 -- "$1" && echo "$had_accounts $had_creds"'
            : 'rm -rf -- "$1" && mkdir -p -m 0700 -- "$1"',
          "restore-clean",
          PROCESS_ROOT,
          ...(boot.spare ? [CLOUD_CLAUDE_ACCOUNTS_ROOT] : []),
        ]),
        dependencyBackupPromise,
      ]);
      if (!cleanup.success) {
        await installing;
        await this.#container.destroy().catch(() => undefined);
        throw new Error(
          `The sandbox could not clean restored state: ${cleanup.stderr.trim().slice(-300) || `exit ${cleanup.exitCode}`}`,
        );
      }
      if (boot.spare) {
        const [hadAccounts, hadCreds] = cleanup.stdout.trim().split(" ");
        console.log(
          JSON.stringify({
            level: "info",
            event: "sandbox_spare_restore_cleaned",
            sandbox: this.ctx.id.toString().slice(0, 12),
            hadRestoredAccounts: hadAccounts === "1",
            hadRestoredCredentials: hadCreds === "1",
          }),
        );
      }
      if (latest) {
        this.ctx.storage.kv.put(DEPENDENCY_BASELINE_KEY, {
          mark: latest.mark,
          fingerprint: latest.fingerprint,
        } satisfies DependencyBaseline);
      }
    } else if (boot.workload === "world" && boot.world) {
      await this.#restoreDependencies(boot.world, boot.size, dependencyBackupPromise, true);
    }
    const depsMs = Date.now() - depsStartedAt;
    const preparedMs = Date.now() - startedAt;
    this.#bootPhase = "code_install";
    const installed = await installing;
    this.#bootPhase = "configure";
    if ("error" in installed) {
      await this.#container.destroy().catch(() => undefined);
      if (boot.workload === "world" && (CODE_GONE.test(errorText(installed.error)) || (await this.#codeSuperseded()))) {
        console.log(
          JSON.stringify({
            level: "warn",
            event: "sandbox_code_superseded",
            sandbox: this.ctx.id.toString().slice(0, 12),
            codeBundle: sandboxCode().sha256,
          }),
        );
        this.ctx.abort("This sandbox's code was superseded by a deploy.");
      }
      throw installed.error;
    }
    const { code } = installed;
    if (this.ctx.storage.kv.get<SandboxEgressPolicy>(BOOTED_EGRESS_KEY)) {
      const trusted = await this.#run(["bash", "-c", TRUST_CONTAINERS_CA]);
      if (!trusted.success) {
        await this.#container.destroy().catch(() => undefined);
        throw new Error(
          `The sandbox could not trust its egress certificate: ${trusted.stderr.trim().slice(-300)}`,
        );
      }
    }
    let savesMountMs: number | undefined;
    let driveViewMountMs: number | undefined;
    if (boot.workload === "world" && boot.world) {
      const mountStartedAt = Date.now();
      const driveView = raceWithDeadline(
        () => this.#run(["timeout", "20", "bash", "-c", MOUNT_DRIVE_VIEW_SCRIPT]),
        25_000,
        () => {
          throw new Error("The Drive view mount did not answer within 25 s.");
        },
      )
        .catch((error: unknown) => ({
          success: false,
          exitCode: -1,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
        }))
        .then((result) => {
          driveViewMountMs = Date.now() - mountStartedAt;
          return result;
        });
      const mounted = await raceWithDeadline(
        () => this.#run(["timeout", "20", "bash", "-c", MOUNT_SAVES_SCRIPT]),
        25_000,
        () => {
          throw new Error("The saves mount did not answer within 25 s.");
        },
      ).catch((error: unknown) => ({
        success: false,
        exitCode: -1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      }));
      savesMountMs = Date.now() - mountStartedAt;
      const driveMounted = await driveView;
      if (!driveMounted.success) {
        console.log(
          JSON.stringify({
            level: "warn",
            event: "sandbox_drive_view_mount_failed",
            sandbox: this.ctx.id.toString().slice(0, 12),
            exitCode: driveMounted.exitCode,
            stderr: driveMounted.stderr.trim().slice(-500),
          }),
        );
      }
      if (!mounted.success) {
        console.log(
          JSON.stringify({
            level: "warn",
            event: "sandbox_saves_mount_failed",
            sandbox: this.ctx.id.toString().slice(0, 12),
            exitCode: mounted.exitCode,
            stderr: mounted.stderr.trim().slice(-500),
          }),
        );
      }
    }
    this.#startedProcesses = new Set();
    if (restored && (budgetSnapshot || unsavedSnapshot) && boot.world) this.#materializedWorld = boot.world;
    this.#codeBundle = code?.sha256 ?? null;
    this.#saveRuntimeHints();
    this.ctx.storage.kv.delete(BOOT_INCOMPLETE_KEY);
    if (budgetSnapshot && restored) this.ctx.storage.kv.delete(BUDGET_SNAPSHOT_KEY);
    if (unsavedSnapshot) await this.#afterUnsavedRestore(unsavedSnapshot, restored && snapshot !== undefined);
    else await this.#unsavedLostToFreshStart();
    console.log(
      JSON.stringify({
        level: "info",
        event: "sandbox_container_started",
        workload: boot.workload,
        instanceSize: boot.size,
        sandbox: this.ctx.id.toString().slice(0, 12),
        ...(this.ctx.id.name ? { name: this.ctx.id.name.slice(0, 16) } : {}),
        source: restored ? "snapshot" : "image",
        ...(restored
          ? {
              snapshotFrom:
                snapshot!.sandbox === this.ctx.id.toString() ? "self" : "owner",
              snapshotBytes: snapshot!.size,
              snapshotAgeMs: startedAt - snapshot!.takenAt,
            }
          : {}),
        ...(stored && !snapshot ? { snapshotSkipped: "image_changed" } : {}),
        ...(code
          ? {
              codeBundle: code.sha256,
              codeSource: code.source,
              codeFetchMs: code.fetchMs,
              codeInstallMs: code.installMs,
            }
          : {}),
        ...(ensureTimings ?? {}),
        snapshotLookupMs,
        ...(savesMountMs !== undefined ? { savesMountMs } : {}),
        ...(driveViewMountMs !== undefined ? { driveViewMountMs } : {}),
        configureMs: bootDetail.configureMs,
        readyProbeMs: bootDetail.readyProbeMs,
        readyAttempts: bootDetail.readyAttempts,
        depsMs,
        bootMs,
        preparedMs,
        readyMs: Date.now() - startedAt,
      }),
    );
  }

  async #codeSuperseded(): Promise<boolean> {
    const { sha256 } = sandboxCode();
    try {
      const response = await this.ctx.exports
        .SandboxCode({ props: { sha256 } })
        .fetch(new Request(sandboxCodeUrl(sha256), { method: "HEAD" }));
      return response.status === 410;
    } catch {
      return false;
    }
  }

  async #installCode(boot: SandboxBoot): Promise<SandboxCodeInstall | null> {
    if (boot.workload !== "world") return null;
    const { sha256 } = sandboxCode();
    const startedAt = Date.now();
    const result = await this.#run([
      "timeout",
      "-k",
      "5",
      "180s",
      SANDBOX_CODE_INSTALL,
      sha256,
      sandboxCodeUrl(sha256),
    ]);
    const installed = result.success
      ? parseSandboxCodeInstall(result.stdout, sha256)
      : null;
    if (installed) return installed;
    const message =
      result.stderr.trim().slice(-500) ||
      `stella-code-install exited ${result.exitCode}`;
    console.log(
      JSON.stringify({
        level: "error",
        event: "sandbox_code_install_failed",
        sandbox: this.ctx.id.toString().slice(0, 12),
        codeBundle: sha256,
        exitCode: result.exitCode,
        installMs: Date.now() - startedAt,
        message,
      }),
    );
    throw new Error(
      `The sandbox could not install Stella's code bundle ${sha256}: ${message}`,
    );
  }

  async #boot(
    boot: SandboxBoot,
    from: { image: string } | { containerSnapshot: { id: string } },
    snapshotDeadlineMs?: number,
  ): Promise<{ configureMs: number; readyProbeMs: number; readyAttempts: number }> {
    const container = this.#container;
    await this.#awaitUnsettledConfigure();
    const startedAt = Date.now();
    const egress = this.#egress(boot);
    const start = crypto.randomUUID();
    this.ctx.storage.kv.put(CONTAINER_START_KEY, start);
    container.start({
      ...from,
      ...(boot.workload === "world" ? { entrypoint: sandboxEntrypoint(start) } : {}),
      instance: INSTANCE_TIERS[boot.size].instance,
      enableInternet: boot.workload !== "app-build" && (egress?.internet ?? true),
      labels: {
        service: "stella-v2",
        workload: boot.workload,
        size: boot.size,
        ...(this.ctx.id.name ? { sandbox: this.ctx.id.name.slice(0, 16) } : {}),
      },
    } as ContainerStartupOptions);
    this.#meterStarting();
    this.ctx.storage.kv.put(BOOT_INCOMPLETE_KEY, true);
    this.ctx.storage.kv.put("boot", boot);
    if (egress) this.ctx.storage.kv.put(BOOTED_EGRESS_KEY, egress);
    else this.ctx.storage.kv.delete(BOOTED_EGRESS_KEY);
    const isSnapshot = "containerSnapshot" in from;
    const deadlineMs = isSnapshot
      ? (snapshotDeadlineMs ?? SNAPSHOT_RESTORE_DEADLINE_MS)
      : boot.spare
        ? 25_000
        : READY_DEADLINE_MS;
    const timeoutError = (): Error =>
      isSnapshot
        ? new SnapshotRestoreTimeoutError(Date.now() - startedAt)
        : new Error("The sandbox container did not become ready.");
    let configuring: Promise<void> | null = null;
    try {
      const configureStartedAt = Date.now();
      configuring = this.#configure(boot);
      configuring.catch(() => undefined);
      await raceWithDeadline(
        () => configuring!,
        deadlineMs,
        () => {
          throw timeoutError();
        },
      );
      const configureMs = Date.now() - configureStartedAt;
      // `start()` returns before the container accepts commands.
      const probeStartedAt = Date.now();
      let readyAttempts = 0;
      let delayMs = 25;
      while (true) {
        readyAttempts += 1;
        const remainingMs = deadlineMs - (Date.now() - startedAt);
        if (remainingMs <= 0) throw timeoutError();
        try {
          const code = await raceWithDeadline(
            (signal) => {
              const probe = container
                .exec(["true"], {
                  stdout: "ignore",
                  stderr: "ignore",
                  signal,
                })
                .then((result) => result.exitCode);
              probe.catch(() => -1);
              return probe;
            },
            Math.min(15_000, remainingMs),
            () => -1,
          );
          if (code === 0) break;
        } catch (error) {
          if (Date.now() - startedAt >= deadlineMs) {
            throw isSnapshot ? timeoutError() : error;
          }
        }
        if (Date.now() - startedAt >= deadlineMs) {
          throw timeoutError();
        }
        await scheduler.wait(Math.min(delayMs, Math.max(10, deadlineMs - (Date.now() - startedAt))));
        delayMs = Math.min(500, delayMs * 2);
      }
      return {
        configureMs,
        readyProbeMs: Date.now() - probeStartedAt,
        readyAttempts,
      };
    } catch (error) {
      this.#configureAttempt += 1;
      await container.destroy().catch(() => undefined);
      if (configuring) await this.#settleAbandonedConfigure(configuring, from);
      throw error;
    }
  }

  async #settleAbandonedConfigure(
    configuring: Promise<void>,
    from: { image: string } | { containerSnapshot: { id: string } },
  ): Promise<void> {
    const startedAt = Date.now();
    const settledConfigure = configuring.then(
      () => "configured" as const,
      (error: unknown) => (error instanceof ConfigureAbandonedError ? ("stopped" as const) : ("failed" as const)),
    );
    const outcome = await raceWithDeadline(
      () => settledConfigure,
      ABANDONED_CONFIGURE_WAIT_MS,
      () => "pending" as const,
    );
    if (outcome === "pending") {
      const unsettled: Promise<void> = configuring
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (this.#unsettledConfigure === unsettled) this.#unsettledConfigure = null;
        });
      this.#unsettledConfigure = unsettled;
    }
    console.log(
      JSON.stringify({
        level: outcome === "pending" ? "error" : "info",
        event: "sandbox_configure_abandoned",
        sandbox: this.ctx.id.toString().slice(0, 12),
        from: "containerSnapshot" in from ? "snapshot" : "image",
        outcome,
        settleMs: Date.now() - startedAt,
      }),
    );
  }

  async #awaitUnsettledConfigure(): Promise<void> {
    const unsettled = this.#unsettledConfigure;
    if (!unsettled) return;
    const settled = await raceWithDeadline(
      () => unsettled.then(() => true),
      ABANDONED_CONFIGURE_WAIT_MS,
      () => false,
    );
    if (!settled) {
      throw new Error("The cloud workspace is still being reset. Try again shortly.");
    }
  }

  async #ensure(boot: SandboxBoot): Promise<void> {
    if (boot.minimumSize && !boot.spare) await this.#replaceUndersized(boot.minimumSize);
    if (this.ctx.storage.kv.get<boolean>(STOP_PENDING_KEY)) this.#clearPendingStop();
    while (true) {
      await this.#stopping.drained();
      const booting = this.#booting.current;
      if (!booting) break;
      this.#reportSlowBoot(booting, "join", boot.spare === true);
      if (this.#spareBoots.has(booting) && !boot.spare) await booting.catch(() => undefined);
      else await booting;
    }
    const kv = this.ctx.storage.kv;
    if (this.#container.running && kv.get<boolean>(BOOT_INCOMPLETE_KEY)) {
      await this.#discardIncomplete();
    }
    if (this.#container.running && kv.get<string>(ADOPTING_KEY) !== undefined) {
      if (boot.spare || !boot.owner || (boot.world && kv.get<string>(WORLD_KEY) !== boot.world)) {
        await this.#stopUnadopted();
        if (this.#container.running) throw new Error("The cloud workspace is still being stopped. Try again shortly.");
      } else {
        await this.#adoptSpare(boot);
      }
    } else if (this.#container.running && !boot.spare && boot.owner && kv.get<string>(SPARE_KEY) !== undefined) {
      if (boot.world && kv.get<string>(WORLD_KEY) !== boot.world) await this.#discardSpare();
      else await this.#adoptSpare(boot);
    }
    if (this.#container.running) {
      await this.#scheduleCapRenewal();
      await this.#extendIdleTimeout(boot);
      return;
    }
    const sandbox = this.ctx.id.toString();
    const world = this.#withWorld(boot);
    const booting = this.#booting.hold((async () => {
      if (this.ctx.storage.kv.get(SPARE_KEY) !== undefined) this.ctx.storage.kv.delete(SPARE_KEY);
      if (this.ctx.storage.kv.get(ADOPTING_KEY) !== undefined) this.ctx.storage.kv.delete(ADOPTING_KEY);
      this.#cancelStaleAdoptingHold();
      const worldRef = this.#world(world);
      const sizeClass = diskClass(world.size);
      const prefetchedSnapshot =
        this.#snapshotsEnabled && worldRef
          ? worldRef.containerSnapshot(sizeClass, this.ctx.id.toString()).catch(() => null)
          : undefined;
      const prefetchedDepBackup =
        world.workload === "world" && worldRef
          ? worldRef.dependencyBackup(sizeClass, this.ctx.id.toString()).catch(() => null)
          : undefined;
      const openMeterStartedAt = Date.now();
      this.#bootPhase = "open_meter";
      await this.#openMeter(world);
      const openMeterMs = Date.now() - openMeterStartedAt;
      try {
        const capLeaseStartedAt = Date.now();
        this.#bootPhase = "cap_lease";
        await this.#admitCapLease(sandbox, world.spare === true);
        const capLeaseMs = Date.now() - capLeaseStartedAt;
        this.#bootPhase = "start";
        await this.#start(
          world,
          { openMeterMs, capLeaseMs },
          { snapshot: prefetchedSnapshot, dependencyBackup: prefetchedDepBackup },
        );
      } catch (error) {
        if (this.ctx.container?.running) await this.#container.destroy().catch(() => undefined);
        if (this.ctx.container?.running) throw error;
        await this.#settleCapLease();
        await this.#closeMeter(Date.now(), undefined, "failed");
        throw error;
      }
      if (world.spare) this.ctx.storage.kv.put(SPARE_KEY, sandboxCode().sha256);
      this.ctx.waitUntil(
        (async () => {
          const baselineStartedAt = Date.now();
          await this.#freshBootBaseline().catch(() => undefined);
          const baselineMs = Date.now() - baselineStartedAt;
          if (baselineMs > 0) {
            console.log(
              JSON.stringify({
                level: "info",
                event: "sandbox_fresh_boot_baseline",
                sandbox: this.ctx.id.toString().slice(0, 12),
                ...(this.ctx.id.name ? { name: this.ctx.id.name.slice(0, 16) } : {}),
                baselineMs,
              }),
            );
          }
        })(),
      );
    })());
    if (world.spare) this.#spareBoots.add(booting);
    this.#reportSlowBoot(booting, "start", world.spare === true);
    await booting;
  }

  #reportSlowBoot(booting: Promise<void>, via: "start" | "join", spare: boolean): void {
    const startedAt = Date.now();
    this.ctx.waitUntil(
      Promise.race([
        booting.then(
          () => true,
          () => true,
        ),
        scheduler.wait(SLOW_BOOT_LOG_MS).then(() => false),
      ]).then((settled) => {
        if (settled || this.#booting.current !== booting) return;
        console.log(
          JSON.stringify({
            level: "error",
            event: "sandbox_boot_slow",
            sandbox: this.ctx.id.toString().slice(0, 12),
            ...(this.ctx.id.name ? { name: this.ctx.id.name.slice(0, 16) } : {}),
            via,
            phase: this.#bootPhase,
            spare,
            waitedMs: Date.now() - startedAt,
          }),
        );
      }),
    );
  }

  #undersized(floor: SandboxInstanceSize): boolean {
    const running = this.ctx.storage.kv.get<SandboxBoot>("boot");
    return (
      this.ctx.container?.running === true &&
      running !== undefined &&
      INSTANCE_SIZES.indexOf(running.size) < INSTANCE_SIZES.indexOf(floor)
    );
  }

  async #replaceUndersized(floor: SandboxInstanceSize): Promise<void> {
    await this.#stopping.drained();
    await this.#booting.drained();
    if (!this.#undersized(floor)) return;
    await this.#releasing.drained();
    if (!this.#undersized(floor)) return;
    const from = this.ctx.storage.kv.get<SandboxBoot>("boot")!.size;
    await this.#stopping.hold((async () => {
      const unsaved = await this.#saveOpenTurn();
      await this.#snapshotReleased();
      this.#clearPendingRelease();
      if (!unsaved) await this.#stopContainer("released");
      if (this.ctx.container?.running) {
        throw new Error("The cloud workspace could not be moved to a larger machine yet. Try again shortly.");
      }
      this.#clearPendingStop();
      console.log(
        JSON.stringify({
          level: "info",
          event: "sandbox_resized",
          sandbox: this.ctx.id.toString().slice(0, 12),
          from,
          to: floor,
        }),
      );
    })());
  }

  /** Old code, or a machine that is about to stop: the next turn gets a new container. */
  #runsSupersededCode(): boolean {
    const boot = this.ctx.storage.kv.get<SandboxBoot>("boot");
    return (
      this.ctx.container?.running === true &&
      boot?.workload === "world" &&
      !boot.spare &&
      (this.#codeBundle !== sandboxCode().sha256 || this.ctx.storage.kv.get(STOP_NOTICE_KEY) !== undefined)
    );
  }

  #sessionLive(): boolean {
    for (const _ of this.ctx.storage.kv.list({ prefix: SESSION_PREFIX })) return true;
    return false;
  }

  /** The last turn whose release has not come; undefined when this container holds no turn's files. */
  #openTurn(): (NonNullable<SandboxSessionConfig["saveTarget"]> & { worldName: string }) | undefined {
    const worldName = this.ctx.storage.kv.get<SandboxBoot>("boot")?.world;
    let open: SandboxSessionConfig | undefined;
    for (const [, session] of this.ctx.storage.kv.list<SandboxSessionConfig>({ prefix: SESSION_PREFIX })) {
      if (session.saveTarget && (session.generation ?? 0) >= (open?.generation ?? 0)) open = session;
    }
    if (!open?.saveTarget || !worldName || this.#materializedWorld !== worldName) return undefined;
    return { ...open.saveTarget, worldName };
  }

  /** Saves the open turn's workspace before its container is replaced. Returns why it could not be saved. */
  async #saveOpenTurn(): Promise<string | undefined> {
    const open = this.#openTurn();
    if (!open) return undefined;
    const error = await this.#retryUnsavedWorld(open, AGENT_STOP_SAVE_TIMEOUT_MS).catch(errorText);
    console.log(
      JSON.stringify({
        level: error ? "error" : "info",
        event: "sandbox_open_turn_saved",
        sandbox: this.ctx.id.toString().slice(0, 12),
        turnId: open.turnId,
        saved: !error,
        ...(error ? { message: error.slice(0, 300) } : {}),
      }),
    );
    return error;
  }

  async #recycleSupersededCode(): Promise<void> {
    await this.#stopping.drained();
    await this.#booting.drained();
    // The workspace an ended turn left is saved (or held) first; its release drops the turn's session when it is done.
    if (this.#runsSupersededCode()) await this.#releasing.drained();
    const kv = this.ctx.storage.kv;
    if (
      !this.#runsSupersededCode() ||
      this.#sessionLive() ||
      this.#inflight > 1 ||
      kv.get(ADOPTING_KEY) !== undefined ||
      kv.get<boolean>(BOOT_INCOMPLETE_KEY) ||
      kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY) !== undefined
    ) {
      return;
    }
    const from = this.#codeBundle;
    const stopNotice = kv.get(STOP_NOTICE_KEY) !== undefined;
    await this.#stopping.hold((async () => {
      await this.#snapshotReleased();
      this.#clearPendingRelease();
      await this.#stopContainer("released");
      if (this.ctx.container?.running) {
        throw new Error("The cloud workspace could not be updated yet. Try again shortly.");
      }
      this.#clearPendingStop();
      const hold = kv.get<StoredBackgroundHold>(BACKGROUND_HOLD_KEY);
      if (hold && (await this.#tellBackgroundStopped(hold, "restart").catch(() => false))) {
        await this.#endBackgroundHold(hold);
      }
      console.log(
        JSON.stringify({
          level: "info",
          event: "sandbox_code_recycled",
          sandbox: this.ctx.id.toString().slice(0, 12),
          from,
          to: sandboxCode().sha256,
          ...(stopNotice ? { stopNotice } : {}),
        }),
      );
    })());
  }

  /**
   * The container was told to stop, and its main process asks what is left to do (sandbox-stop-notice.ts). Saves what
   * it holds on every call, because work may go on until the machine is gone, and stops it here once nothing needs it.
   */
  async stopping(start: string): Promise<SandboxStopAnswer> {
    if (this.ctx.storage.kv.get(CONTAINER_START_KEY) !== start) return "gone";
    this.#stopNotice ??= this.#onStopNotice(start).finally(() => {
      this.#stopNotice = undefined;
    });
    const step = this.#stopNotice;
    this.ctx.waitUntil(step.catch(() => undefined));
    return await step;
  }

  async #onStopNotice(start: string): Promise<SandboxStopAnswer> {
    const kv = this.ctx.storage.kv;
    await this.#booting.settled();
    await this.#stopping.drained();
    if (kv.get(CONTAINER_START_KEY) !== start) return "gone";
    const running = this.ctx.container?.running === true;
    const open = this.#openTurn();
    const unsaved = kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
    const background = kv.get<StoredBackgroundHold>(BACKGROUND_HOLD_KEY);
    const holds = {
      holds: this.#sessionLive() ? "turn" : unsaved ? "unsaved" : background ? "background" : "nothing",
      threadId: unsaved?.threadId ?? background?.threadId ?? open?.view,
    };
    const startedAt = Date.now();
    const notice = kv.get<StopNotice>(STOP_NOTICE_KEY) ?? { at: startedAt, seenAt: startedAt, saves: 0 };
    if (notice.at === startedAt) this.#logStopNotice("sandbox_stop_notice", notice, { ...holds, ...(running ? {} : { running }) });
    kv.put(STOP_NOTICE_KEY, { ...notice, seenAt: startedAt });
    // Cloudflare already counts it as stopped, so nothing can be run in it from here.
    if (!running) return this.#sessionLive() ? "gone" : "exit";
    let failure: string | undefined;
    let kept = false;
    if (open) {
      failure = await this.#retryUnsavedWorld(open, AGENT_STOP_SAVE_TIMEOUT_MS).catch(errorText);
    } else if (unsaved) {
      await this.#checkUnsavedHold(unsaved);
      let held = kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
      // The files are still only here: keep a disk copy the next run starts from, and go on trying if that fails too.
      if (held && (held.snapshotAttempts ?? 0) < UNSAVED_SNAPSHOT_ATTEMPTS - 1) {
        await this.#preserveUnsaved(held);
        held = kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
        kept = held === undefined;
      }
      failure = held && (held.worldError ?? held.driveError ?? "The save did not complete.");
    } else if (background?.save) {
      failure = await this.#retryUnsavedWorld(background.save, AGENT_STOP_SAVE_TIMEOUT_MS, true).catch(errorText);
    }
    // The next turn replaced the container while this saved: the notice, and this call, belong to the old one.
    if (kv.get<StopNotice>(STOP_NOTICE_KEY)?.at !== notice.at) return "gone";
    const seenAt = Date.now();
    if (open || unsaved || background?.save) {
      const outcome = failure !== undefined ? "failed" : kept ? "kept in a disk copy" : "saved";
      if (notice.outcome !== outcome) {
        this.#logStopNotice("sandbox_stop_notice_saved", notice, {
          ...holds,
          outcome,
          saveSeconds: seconds(startedAt, seenAt),
          secondsSinceNotice: seconds(notice.at, seenAt),
          ...(failure ? { message: failure.slice(0, 300) } : {}),
        });
      }
      Object.assign(notice, { outcome, saves: notice.saves + (outcome === "saved" ? 1 : 0) });
    }
    kv.put(STOP_NOTICE_KEY, { ...notice, seenAt } satisfies StopNotice);
    if (
      this.#sessionLive() ||
      this.#inflight > 0 ||
      this.#releasing.current ||
      this.#agentStop.current ||
      this.#booting.current ||
      this.#stopping.current ||
      kv.get(ADOPTING_KEY) !== undefined ||
      kv.get(UNSAVED_HOLD_KEY) !== undefined ||
      kv.get(BACKGROUND_HOLD_KEY) !== undefined
    ) {
      return "stay";
    }
    await this.#stopping.hold((async () => {
      if (kv.get(RELEASE_DUE_KEY) !== undefined) await this.#snapshotReleased().catch(() => undefined);
      this.#clearPendingRelease();
      await this.#stopContainer("released");
      if (!this.ctx.container?.running) this.#clearPendingStop();
    })());
    return this.ctx.container?.running ? "stay" : "exit";
  }

  #logStopNotice(event: string, notice: StopNotice, fields: Record<string, unknown>): void {
    console.log(
      JSON.stringify({
        level: "info",
        event,
        sandbox: this.ctx.id.toString().slice(0, 12),
        ...(this.ctx.id.name ? { name: this.ctx.id.name.slice(0, 16) } : {}),
        noticeAt: notice.at,
        ...fields,
      }),
    );
  }

  #cancelStaleAdoptingHold(): void {
    const kv = this.ctx.storage.kv;
    const hold = kv.get<ContainerMeter>(ADOPTING_HOLD_KEY);
    if (!hold) return;
    const closing = kv.get<ClosingMeter[]>(METER_CLOSING_KEY) ?? [];
    closing.push({ meter: hold, until: hold.settledThrough, outcome: "aborted" });
    kv.put(METER_CLOSING_KEY, closing);
    kv.delete(ADOPTING_HOLD_KEY);
  }

  async #adoptSpare(boot: SandboxBoot): Promise<void> {
    const kv = this.ctx.storage.kv;
    const installed = kv.get<string>(ADOPTING_KEY) ?? kv.get<string>(SPARE_KEY) ?? "";
    kv.put(ADOPTING_KEY, installed);
    if (kv.get(SPARE_KEY) !== undefined) kv.delete(SPARE_KEY);
    this.#cancelStaleAdoptingHold();
    await this.#booting.hold((async () => {
      const stored = kv.get<SandboxBoot>("boot");
      const owned = { ...this.#withWorld(boot), size: stored?.size ?? boot.size };
      const storedIdleTimeoutMs = stored ? resolvedIdleTimeoutMs(stored) : 0;
      const idleTimeoutMs = Math.max(resolvedIdleTimeoutMs(owned), storedIdleTimeoutMs);
      const needsTimeoutUpdate = !stored || storedIdleTimeoutMs !== idleTimeoutMs;
      kv.put("boot", { ...owned, idleTimeoutMs });
      try {
        const adoptStartedAt = Date.now();
        let handoffCpuUsec: number | undefined;
        let readCpuMs = 0;
        let closeMeterMs = 0;
        let reinstallMs = 0;
        let openMeterMs = 0;
        let reinstalled: SandboxCodeInstall | null = null;
        if (owned.owner) {
          const now = Date.now();
          const nextMeter: ContainerMeter = {
            owner: owned.owner,
            size: owned.size,
            run: crypto.randomUUID(),
            startedAt: now,
            settledThrough: now,
            seq: 0,
            lastSeenAt: now,
            phase: "requesting",
          };
          kv.put(ADOPTING_HOLD_KEY, nextMeter);
          if (kv.get<number>(METER_DUE_KEY) === undefined) kv.put(METER_DUE_KEY, now + METER_TICK_MS);
          const timeoutWork = needsTimeoutUpdate
            ? this.#container.setInactivityTimeout(idleTimeoutMs)
            : Promise.resolve();
          const cpuWork = this.#readCpu().then((cpu) => {
            readCpuMs = Date.now() - adoptStartedAt;
            return cpu;
          });
          const reserveWork = (async () => {
            const openStartedAt = Date.now();
            const [, hold] = await Promise.all([
              this.#armAlarm().then(() => this.ctx.storage.sync()),
              this.#gate(owned.owner!).reserveSpend({
                id: meterReservationId(nextMeter),
                ...containerHold(owned.size, now),
                requireCloudSandbox: true,
              }),
            ]);
            openMeterMs = Date.now() - openStartedAt;
            return hold;
          })();
          const [timeoutResult, cpuResult, reserveResult] = await Promise.allSettled([
            timeoutWork,
            cpuWork,
            reserveWork,
          ]);
          if (timeoutResult.status === "rejected") throw timeoutResult.reason;
          if (reserveResult.status === "rejected") throw reserveResult.reason;
          handoffCpuUsec = cpuResult.status === "fulfilled" ? cpuResult.value : undefined;
          const hold = reserveResult.value;
          if (!hold.reserved) {
            this.#cancelStaleAdoptingHold();
            const message = refusalMessage(hold, owned.size);
            this.#meterLog("container_start_refused", {
              instanceSize: owned.size,
              plan: hold.plan,
              message,
            });
            throw containerBudgetError(message);
          }
          const closeMeterStartedAt = Date.now();
          await this.#closeMeter(Date.now(), handoffCpuUsec, "succeeded", { flush: false });
          this.ctx.waitUntil(this.#flushClosing().catch(() => undefined));
          closeMeterMs = Date.now() - closeMeterStartedAt;
          const reinstallStartedAt = Date.now();
          reinstalled = installed !== sandboxCode().sha256 ? await this.#installCode(owned) : null;
          reinstallMs = Date.now() - reinstallStartedAt;
          if (kv.get(BUDGET_STOP_KEY) !== undefined) kv.delete(BUDGET_STOP_KEY);
          kv.delete(ADOPTING_HOLD_KEY);
          kv.put(METER_KEY, { ...nextMeter, phase: "reserved" } satisfies ContainerMeter);
          this.#meterStarting();
          this.#meterBaseline({ handoffCpuUsec });
        } else {
          const [, cpu] = await Promise.all([
            needsTimeoutUpdate
              ? this.#container.setInactivityTimeout(idleTimeoutMs)
              : Promise.resolve(),
            this.#readCpu(),
          ]);
          handoffCpuUsec = cpu;
          readCpuMs = Date.now() - adoptStartedAt;
          const closeMeterStartedAt = Date.now();
          await this.#closeMeter(Date.now(), handoffCpuUsec, "succeeded", { flush: false });
          this.ctx.waitUntil(this.#flushClosing().catch(() => undefined));
          closeMeterMs = Date.now() - closeMeterStartedAt;
          const reinstallStartedAt = Date.now();
          reinstalled = installed !== sandboxCode().sha256 ? await this.#installCode(owned) : null;
          reinstallMs = Date.now() - reinstallStartedAt;
          const openMeterStartedAt = Date.now();
          await this.#openMeter(owned, { flushClosing: false });
          openMeterMs = Date.now() - openMeterStartedAt;
          this.#meterStarting();
          this.#meterBaseline({ handoffCpuUsec });
        }
        if (owned.workload === "world") {
          this.#codeBundle = sandboxCode().sha256;
          this.#saveRuntimeHints();
        }
        kv.delete(ADOPTING_KEY);
        console.log(
          JSON.stringify({
            level: "info",
            event: "sandbox_spare_adopted",
            sandbox: this.ctx.id.toString().slice(0, 12),
            ...(this.ctx.id.name ? { name: this.ctx.id.name.slice(0, 16) } : {}),
            instanceSize: owned.size,
            timeoutMs: 0,
            readCpuMs,
            closeMeterMs,
            reinstallMs,
            openMeterMs,
            totalMs: Date.now() - adoptStartedAt,
            ...(reinstalled ? { codeReinstalled: true, codeInstallMs: reinstalled.installMs } : {}),
          }),
        );
      } catch (error) {
        await this.#stopUnadopted();
        throw error;
      }
    })());
  }

  async #stopUnadopted(): Promise<void> {
    const kv = this.ctx.storage.kv;
    this.#cancelStaleAdoptingHold();
    if (kv.get<string>(ADOPTING_KEY) === undefined) {
      await this.#flushClosing();
      return;
    }
    if (this.ctx.container?.running) {
      const cpuUsec = await this.#readCpu();
      const stopped = await this.#container.destroy().then(
        () => true,
        (error: unknown) => {
          this.#meterLog("sandbox_unadopted_stop_failed", { message: errorText(error) });
          return false;
        },
      );
      if (!stopped) {
        await this.#flushClosing();
        if (kv.get<number>(METER_DUE_KEY) === undefined) kv.put(METER_DUE_KEY, Date.now() + METER_TICK_MS);
        await this.#armAlarm();
        return;
      }
      await this.#closeMeter(Date.now(), cpuUsec, "failed");
    } else {
      await this.#flushClosing();
    }
    kv.delete(ADOPTING_KEY);
    await this.#settleCapLease();
  }

  async #discardIncomplete(): Promise<void> {
    await this.#booting.hold((async () => {
      const cpuUsec = await this.#readCpu();
      await this.#container.destroy();
      if (this.ctx.container?.running) {
        throw new Error("The cloud workspace is still being reset. Try again shortly.");
      }
      this.#cancelStaleAdoptingHold();
      await this.#closeMeter(Date.now(), cpuUsec, "failed");
      const kv = this.ctx.storage.kv;
      kv.delete(BOOT_INCOMPLETE_KEY);
      if (kv.get(SPARE_KEY) !== undefined) kv.delete(SPARE_KEY);
      if (kv.get(ADOPTING_KEY) !== undefined) kv.delete(ADOPTING_KEY);
      this.#clearRuntimeHints();
      await this.#settleCapLease();
      console.log(
        JSON.stringify({
          level: "warn",
          event: "sandbox_incomplete_boot_discarded",
          sandbox: this.ctx.id.toString().slice(0, 12),
        }),
      );
    })());
  }

  async #discardSpare(): Promise<void> {
    await this.#booting.hold((async () => {
      const cpuUsec = await this.#readCpu();
      await this.#container.destroy();
      await this.#closeMeter(Date.now(), cpuUsec, "succeeded");
      this.ctx.storage.kv.delete(SPARE_KEY);
      await this.#settleCapLease();
      console.log(
        JSON.stringify({
          level: "warn",
          event: "sandbox_spare_world_refused",
          sandbox: this.ctx.id.toString().slice(0, 12),
        }),
      );
    })());
  }

  #withWorld(input: SandboxBoot): SandboxBoot {
    const kv = this.ctx.storage.kv;
    let boot = input;
    if (boot.spare) {
      // The spare's owner is not billed until adoption, so later calls must not inherit it.
    } else if (boot.owner) {
      if (kv.get<string>(OWNER_KEY) !== boot.owner) kv.put(OWNER_KEY, boot.owner);
    } else {
      const owner = kv.get<string>(OWNER_KEY);
      if (owner) boot = { ...boot, owner };
    }
    if (boot.world) {
      if (this.ctx.storage.kv.get<string>(WORLD_KEY) !== boot.world) {
        this.ctx.storage.kv.put(WORLD_KEY, boot.world);
      }
      return boot;
    }
    const world = this.ctx.storage.kv.get<string>(WORLD_KEY);
    return world ? { ...boot, world } : boot;
  }

  async #run(
    argv: string[],
    options: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<SandboxExecResult> {
    const process = await this.#container.exec(argv, {
      cwd: options.cwd ?? "/",
      env: cleanEnv(BASE_ENV, options.env),
    });
    const output = await process.output();
    return {
      success: output.exitCode === 0,
      exitCode: output.exitCode,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
    };
  }

  async state(): Promise<SandboxState> {
    return await this.#active(async () => {
      if (!this.ctx.container?.running) return { status: "stopped" };
      const boot = this.ctx.storage.kv.get<SandboxBoot>("boot");
      return { status: "running", ...(boot ? { size: boot.size } : {}) };
    });
  }

  async ensure(boot: SandboxBoot): Promise<SandboxState> {
    return await this.#active(async () => {
      await this.#ensure(boot);
      return await this.state();
    });
  }

  // The platform has no snapshot delete; an unreferenced one expires in 30 days.
  async destroy(options: { keepSnapshot?: boolean; save?: SandboxUnsavedHold } = {}): Promise<void> {
    if (options.save && options.keepSnapshot) await this.#saveBeforeDestroy(options.save);
    const unsavedHold = this.ctx.storage.kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
    if (options.keepSnapshot && unsavedHold && this.ctx.container?.running) await this.#preserveUnsaved(unsavedHold, true);
    if (!options.keepSnapshot) {
      this.#clearPendingRelease();
      this.#clearPendingStop();
      this.ctx.storage.kv.delete(UNSAVED_HOLD_KEY);
      this.ctx.storage.kv.delete(UNSAVED_SNAPSHOT_KEY);
      this.ctx.storage.kv.delete(BUDGET_SNAPSHOT_KEY);
      await this.#world(this.ctx.storage.kv.get<SandboxBoot>("boot"))
        ?.forgetContainerSnapshot({ sandbox: this.ctx.id.toString() })
        .catch(() => undefined);
    }
    await this.#booting.settled();
    if (this.ctx.container?.running) {
      const cpuUsec = await this.#readCpu();
      await this.#container.destroy();
      this.#clearRuntimeHints();
      await this.#closeMeter(Date.now(), cpuUsec, "succeeded");
    } else {
      this.#clearRuntimeHints();
      await this.#closeMeter(Date.now(), undefined, "succeeded");
    }
    await this.#settleCapLease();
  }

  /**
   * Before a container is replaced (a larger size after running out of memory), its files are saved, or else kept in
   * a disk copy the replacement starts from and saves again: never only in the container that is about to go.
   */
  async #saveBeforeDestroy(save: SandboxUnsavedHold): Promise<void> {
    await this.#booting.settled();
    if (!this.ctx.container?.running) return;
    const saved = await this.#saveAfterAgentStop(save);
    this.#logUnsaved(saved.worldError || saved.driveError ? "error" : "info", "agent_replaced_save", save, {
      stopped: saved.stopped,
      ...(saved.detail ? { detail: saved.detail } : {}),
      ...(saved.worldError ? { saveError: saved.worldError.slice(0, 300) } : {}),
      ...(saved.driveError ? { drivePending: true } : {}),
    });
    if (!saved.worldError && !saved.driveError) return;
    const now = Date.now();
    const { worldError: _asked, driveError: _askedDrive, ...base } = save;
    const hold: StoredUnsavedHold = {
      ...base,
      ...(saved.worldError ? { worldError: saved.worldError } : {}),
      ...(saved.driveError ? { driveError: saved.driveError } : {}),
      since: now,
      until: now + UNSAVED_HOLD_MAX_MS,
      checkAt: now + UNSAVED_RETRY_MS[0],
      attempts: 0,
      generation: this.ctx.storage.kv.get<number>(SESSION_GENERATION_KEY) ?? 0,
    };
    try {
      const snapshot = await this.#recoverySnapshot("stella-unsaved");
      this.ctx.storage.kv.put(UNSAVED_SNAPSHOT_KEY, { ...snapshot, hold } satisfies StoredUnsavedSnapshot);
      await this.ctx.storage.sync();
      this.#logUnsaved("warn", "unsaved_hold_kept_in_snapshot", hold, { replaced: true });
      await this.#tellUnsaved(hold, "kept").catch(() => false);
    } catch (error) {
      this.#logUnsaved("error", "unsaved_hold_lost", hold, { replaced: true, message: errorText(error).slice(0, 300) });
      await this.#tellUnsaved(hold, "lost").catch(() => false);
    }
  }

  async release(options: SandboxReleaseOptions = {}): Promise<void> {
    const kv = this.ctx.storage.kv;
    const sessionKey = options.sessionId === undefined ? undefined : `${SESSION_PREFIX}${options.sessionId}`;
    const generation = (sessionKey && kv.get<SandboxSessionConfig>(sessionKey)?.generation) || 0;
    let stopNow = false;
    await this.#releasing.hold(
      this.#noteUnsavedRelease(options, generation).then((stop) => {
        stopNow = stop;
      }),
    );
    // Only now: while a session is recorded, its container is not recycled for new code. This also drops earlier
    // turns whose release never came: their files were in this turn's workspace.
    for (const [key, session] of [...kv.list<SandboxSessionConfig>({ prefix: SESSION_PREFIX })]) {
      if ((key === sessionKey || (sessionKey && session.saveTarget)) && (session.generation ?? 0) <= generation) kv.delete(key);
    }
    if (options.sessionId !== undefined && this.#newerSession(generation)) return;
    const meter = kv.get<ContainerMeter>(METER_KEY);
    if (meter?.saveUntil !== undefined && options.saved && !options.unsaved) {
      const { needsCheckpoint: _saved, ...checkpointed } = meter;
      kv.put(METER_KEY, checkpointed);
    }
    const work = options.background;
    const warm = stopNow ? false : options.warm;
    if (work && (warm === false || !this.ctx.container?.running)) {
      await this.#tellBackgroundStopped(work, "restart").catch(() => false);
      await this.#gate(work.ownerId)
        .releaseAgentContainer({ sandboxId: work.sandboxId, holder: work.holder })
        .catch(() => undefined);
    }
    if (!this.ctx.container?.running) return;
    const now = Date.now();
    const previous = kv.get<StoredBackgroundHold>(BACKGROUND_HOLD_KEY);
    if (previous) await this.#endBackgroundHold(previous);
    const held = work && warm !== false ? this.#registerBackgroundHold(work, now) : false;
    if (work && warm !== false && !held && !this.#stageBackgroundSave(work, generation)) {
      await this.#gate(work.ownerId)
        .releaseAgentContainer({ sandboxId: work.sandboxId, holder: work.holder })
        .catch(() => undefined);
    }
    const releasedWarmMs =
      warm === false
        ? 0
        : held
          ? BACKGROUND_HOLD_MAX_MS
          : Number.isSafeInteger(options.warmMs) && options.warmMs! >= 0
            ? Math.min(options.warmMs!, MAX_IDLE_TIMEOUT_MS)
            : WARM_WINDOW_MS;
    const unsavedHold = kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
    const warmMs = unsavedHold
      ? Math.max(releasedWarmMs, unsavedHold.until - now + WARM_WINDOW_MS)
      : releasedWarmMs;
    kv.delete(STOP_ATTEMPTS_KEY);
    if (options.snapshot === false) {
      this.#clearPendingRelease();
      kv.put(STOP_DUE_KEY, Date.now() + warmMs);
      kv.put(STOP_PENDING_KEY, true);
      kv.put(STOP_GENERATION_KEY, generation);
      await this.#armAlarm();
      return;
    }
    const snapshotDue = Date.now() + RELEASE_DELAY_MS;
    kv.delete(RELEASE_ATTEMPTS_KEY);
    kv.put(RELEASE_DUE_KEY, snapshotDue);
    kv.put(STOP_DUE_KEY, snapshotDue + warmMs);
    kv.put(STOP_PENDING_KEY, true);
    kv.put(STOP_GENERATION_KEY, generation);
    await this.#armAlarm();
  }

  #heldForBackground(): boolean {
    const hold = this.ctx.storage.kv.get<StoredBackgroundHold>(BACKGROUND_HOLD_KEY);
    return hold !== undefined && hold.until > Date.now() && Boolean(this.ctx.container?.running);
  }

  #held(): boolean {
    return (
      this.#heldForBackground() ||
      (this.ctx.storage.kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY) !== undefined && Boolean(this.ctx.container?.running))
    );
  }

  #logUnsaved(level: "info" | "warn" | "error", event: string, hold: SandboxUnsavedHold, fields: Record<string, unknown> = {}): void {
    console.log(
      JSON.stringify({
        level,
        event,
        sandbox: this.ctx.id.toString().slice(0, 12),
        threadId: hold.threadId,
        turnId: hold.turnId,
        ...(hold.worldError ? { worldError: hold.worldError.slice(0, 300) } : {}),
        ...(hold.driveError ? { driveError: hold.driveError.slice(0, 300) } : {}),
        ...fields,
      }),
    );
  }

  /**
   * Stops what is left of an agent whose turn ended without its own save, then saves its workspace once. The check for
   * a newer session and the stop are one step a new session waits for (putSession), so a turn that starts here at that
   * moment is never killed; the save itself runs outside it. When the stop cannot be confirmed (stopUnconfirmed), the
   * container is saved once and stopped before any new session can start in it, because the old agent may still act.
   */
  async #saveAfterAgentStop(
    hold: SandboxUnsavedHold,
    fence: { generation?: number; stopUnconfirmed?: boolean } = {},
  ): Promise<AgentStopSave> {
    const newer = () => fence.generation !== undefined && this.#newerSession(fence.generation);
    if (newer()) return { stopped: false, superseded: true };
    let result: AgentStopSave = { stopped: false };
    await this.#agentStop.hold(
      (async () => {
        const stop = await withInfrastructureDeadline(
          this.#run([...timeoutArgv(20_000), "bash", "-c", STOP_AGENT_SCRIPT, "stop-agent", DRIVE_VIEW_PENDING]),
          30_000,
          "The agent stop did not finish.",
        ).catch((error: unknown): SandboxExecResult => ({ success: false, exitCode: -1, stdout: "", stderr: errorText(error) }));
        const detail = (stop.success ? "" : stop.stdout.trim() || stop.stderr.trim() || `exit ${stop.exitCode}`).slice(0, 300);
        result = {
          stopped: stop.success,
          ...(detail ? { detail } : {}),
          ...(stop.stdout.includes("drive-pending")
            ? { driveError: "The agent stopped before its Drive changes were written back." }
            : {}),
        };
        if (stop.success || !fence.stopUnconfirmed) return;
        const worldError = await this.#retryUnsavedWorld(hold, AGENT_STOP_SAVE_TIMEOUT_MS).catch((error: unknown) => errorText(error));
        if (worldError) result.worldError = worldError;
        await this.#stopAfterUnconfirmedAgentStop();
      })(),
    );
    if (!result.stopped && fence.stopUnconfirmed) return result;
    if (newer()) return { ...result, superseded: true };
    const worldError = await this.#retryUnsavedWorld(hold, AGENT_STOP_SAVE_TIMEOUT_MS).catch((error: unknown) => errorText(error));
    return worldError ? { ...result, worldError } : result;
  }

  /** A stopped agent's processes may still run: stop the container now, keeping any earlier unsaved hold in a disk copy. */
  async #stopAfterUnconfirmedAgentStop(): Promise<void> {
    const previous = this.ctx.storage.kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
    if (previous) await this.#preserveUnsaved(previous, true).catch(() => undefined);
    this.#clearPendingRelease();
    const inFlight = this.#stopping.current;
    if (inFlight) await inFlight.catch(() => undefined);
    else if (this.ctx.container?.running) await this.#stopping.hold(this.#stopContainer("released")).catch(() => undefined);
  }
  /** Returns true when the container must stop now instead of staying warm (an agent stop that was not confirmed). */
  async #noteUnsavedRelease(options: SandboxReleaseOptions, generation: number): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const previous = kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
    let unsaved = options.unsaved;
    if (unsaved && options.stopAgent && this.ctx.container?.running) {
      const releaseSlot = (hold: SandboxUnsavedHold) =>
        this.#gate(hold.ownerId).releaseAgentContainer({ sandboxId: hold.sandboxId, holder: hold.holder }).catch(() => undefined);
      const saved = await this.#saveAfterAgentStop(unsaved, { generation, stopUnconfirmed: true });
      if (saved.superseded && saved.stopped) {
        // A newer turn started here after the stop; it saves this workspace itself, and its own ending is covered.
        this.#logUnsaved("info", "agent_stopped_save_superseded", unsaved, { stopped: true });
        await releaseSlot(unsaved);
        return false;
      }
      if (saved.superseded) {
        // A newer turn already runs here and saves this workspace itself; never stop its processes.
        await releaseSlot(unsaved);
        return false;
      }
      this.#logUnsaved(saved.worldError || saved.driveError ? "error" : "info", "agent_stopped_save", unsaved, {
        stopped: saved.stopped,
        ...(saved.detail ? { detail: saved.detail } : {}),
        ...(saved.worldError ? { saveError: saved.worldError.slice(0, 300) } : {}),
        ...(saved.driveError ? { drivePending: true } : {}),
      });
      if (!saved.worldError && !saved.driveError) {
        await releaseSlot(unsaved);
        return !saved.stopped;
      }
      const { worldError: _asked, driveError: _askedDrive, ...base } = unsaved;
      const meter = kv.get<ContainerMeter>(METER_KEY);
      if (
        saved.worldError &&
        meter &&
        options.agentStartedAt !== undefined &&
        meter.startedAt > options.agentStartedAt &&
        this.#materializedWorld !== unsaved.worldName
      ) {
        // This container started after the agent did and never held its workspace: there is nothing here to save again.
        const gone: StoredUnsavedHold = { ...unsaved, since: now, until: now, checkAt: now, attempts: 0, generation };
        this.#logUnsaved("warn", "agent_gone_before_save", gone, { startedAt: options.agentStartedAt, replaced: true });
        await this.#tellUnsaved(gone, "unsure", options.agentStartedAt).catch(() => false);
        await releaseSlot(unsaved);
        return !saved.stopped;
      }
      const failed: SandboxUnsavedHold = {
        ...base,
        ...(saved.worldError ? { worldError: saved.worldError } : {}),
        ...(saved.driveError ? { driveError: saved.driveError } : {}),
      };
      if (!saved.stopped) {
        // Never keep a container where a stopped agent might still act: it was stopped already; say what was lost.
        const lost: StoredUnsavedHold = { ...failed, since: previous?.since ?? now, until: now, checkAt: now, attempts: 0, generation };
        await this.#tellUnsaved(lost, "lost").catch(() => false);
        await releaseSlot(unsaved);
        return true;
      }
      if (this.#newerSession(generation)) {
        // A newer turn started during the save; it saves this workspace itself, so no hold is kept for this one.
        this.#logUnsaved("info", "agent_stopped_save_superseded", failed, { stopped: true });
        await releaseSlot(unsaved);
        return false;
      }
      unsaved = failed;
    }
    if (unsaved) {
      if (!this.ctx.container?.running) {
        const lost: StoredUnsavedHold = {
          ...unsaved,
          since: options.stopAgent ? now : (previous?.since ?? now),
          until: now,
          checkAt: now,
          attempts: 0,
          generation,
        };
        if (previous) kv.delete(UNSAVED_HOLD_KEY);
        if (options.stopAgent && previous) {
          // An earlier run's save was tried and failed, and its hold is still open: those changes are older than this
          // run and are lost with the container, unless an earlier step already kept them in a disk copy.
          const kept = kv.get<StoredUnsavedSnapshot>(UNSAVED_SNAPSHOT_KEY)?.hold.since === previous.since;
          this.#logUnsaved(kept ? "warn" : "error", kept ? "unsaved_hold_kept_in_snapshot" : "unsaved_hold_container_gone", previous);
          await this.#tellUnsaved(previous, kept ? "kept" : "lost").catch(() => false);
          if (previous.holder !== unsaved.holder) {
            await this.#gate(previous.ownerId)
              .releaseAgentContainer({ sandboxId: previous.sandboxId, holder: previous.holder })
              .catch(() => undefined);
          }
        }
        if (options.stopAgent) {
          // No save was tried: the container was already gone (a deploy, a crash of the host), so whether anything was
          // left unsaved is unknown. Say that, not that changes are lost.
          this.#logUnsaved("warn", "agent_gone_before_save", lost, {
            ...(options.agentStartedAt ? { startedAt: options.agentStartedAt } : {}),
          });
          await this.#tellUnsaved(lost, "unsure", options.agentStartedAt).catch(() => false);
        } else {
          this.#logUnsaved("error", "unsaved_hold_container_gone", lost);
          await this.#tellUnsaved(lost, "lost").catch(() => false);
        }
        await this.#gate(unsaved.ownerId)
          .releaseAgentContainer({ sandboxId: unsaved.sandboxId, holder: unsaved.holder })
          .catch(() => undefined);
        return false;
      }
      const newer = !previous || generation >= previous.generation;
      const hold: StoredUnsavedHold = {
        ...(newer ? unsaved : previous!),
        since: previous?.since ?? now,
        until: previous?.until ?? now + UNSAVED_HOLD_MAX_MS,
        checkAt: now + UNSAVED_RETRY_MS[0],
        attempts: previous?.attempts ?? 0,
        generation: Math.max(generation, previous?.generation ?? 0),
      };
      kv.put(UNSAVED_HOLD_KEY, hold);
      const dropped = previous && previous.holder !== hold.holder ? previous : !newer ? unsaved : undefined;
      if (dropped) {
        await this.#gate(dropped.ownerId)
          .releaseAgentContainer({ sandboxId: dropped.sandboxId, holder: dropped.holder })
          .catch(() => undefined);
      }
      this.#logUnsaved("error", "unsaved_hold_registered", hold, { until: hold.until });
      await this.#armAlarm();
      if (options.stopAgent && newer) await this.#tellUnsaved(hold, "held").catch(() => false);
      return false;
    }
    if (previous && options.saved && generation > previous.generation) {
      await this.#endUnsavedHold(previous);
      this.#logUnsaved("info", "unsaved_hold_saved_by_turn", previous);
      if (!previous.backgroundSave || previous.worldError || previous.driveError) await this.#tellUnsaved(previous, "saved").catch(() => false);
    }
    return false;
  }

  async #endUnsavedHold(hold: StoredUnsavedHold): Promise<void> {
    const current = this.ctx.storage.kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
    if (current && current.since === hold.since && current.generation === hold.generation) {
      this.ctx.storage.kv.delete(UNSAVED_HOLD_KEY);
    }
    await this.#gate(hold.ownerId)
      .releaseAgentContainer({ sandboxId: hold.sandboxId, holder: hold.holder })
      .catch(() => undefined);
  }

  #releaseAfterUnsaved(): void {
    const kv = this.ctx.storage.kv;
    if (!kv.get<boolean>(STOP_PENDING_KEY) || !this.ctx.container?.running || this.#heldForBackground()) return;
    kv.delete(STOP_ATTEMPTS_KEY);
    kv.put(STOP_DUE_KEY, Date.now() + WARM_WINDOW_MS);
  }

  async #tellUnsaved(
    hold: StoredUnsavedHold,
    outcome: "saved" | "kept" | "lost" | "held" | "unsure",
    startedAt?: number,
  ): Promise<boolean> {
    const when = new Date(hold.since).toISOString().slice(0, 16).replace("T", " ");
    const reason = hold.worldError ?? hold.driveError ?? "The final background save did not complete.";
    const task = `task ${hold.threadId}'s`;
    const text =
      outcome === "unsure"
        ? agentGoneBeforeSaveNote(hold.threadId, startedAt)
        : outcome === "held"
        ? unsavedWorkspaceNote(hold.threadId, { world: hold.worldError, drive: hold.driveError })
        : outcome === "saved"
        ? `[SAVED: ${task} workspace changes from ${when} UTC, which could not be saved then, are saved now. Tell the user.]`
        : outcome === "kept"
          ? `[NOT SAVED: ${task} workspace changes from ${when} UTC still could not be saved (${reason.slice(0, 300)}). They are kept in a saved copy of its workspace, which its next run starts from and saves. Tell the user.]`
          : `[LOST: ${task} workspace changes from ${when} UTC could not be saved, and its container stopped before a retry could save them, so they are lost (${reason.slice(0, 300)}). Tell the user.]`;
    const response = (await this.#gate(hold.ownerId).ownerInternal({
      name: "agentThreads.workspaceSave",
      args: {
        ownerGeneration: hold.ownerGeneration,
        threadId: hold.threadId,
        ...(hold.conversationId ? { conversationId: hold.conversationId } : {}),
        eventId: `workspace-save:${this.ctx.id.toString().slice(0, 24)}:${hold.since}:${outcome}`,
        text,
      },
      ownerGeneration: hold.ownerGeneration,
    })) as RpcResponse<unknown>;
    return response.ok || response.error.code === "NOT_FOUND";
  }

  async #retryUnsavedWorld(
    hold: Pick<StoredUnsavedHold, "worldName" | "turnId" | "attemptGeneration" | "view">,
    timeoutMs = UNSAVED_SAVE_TIMEOUT_MS,
    backgroundSave = false,
  ): Promise<string | undefined> {
    const origin = (this.env.CLOUD_BUILDER_PUBLIC_URL as string | undefined)?.replace(/\/+$/u, "");
    if (!origin) return "Cloud containers are not configured.";
    const capability = await issueWorldCapability({
      secret: builderServiceSecret(this.env),
      worldName: hold.worldName,
      turnId: hold.turnId,
      attemptGeneration: hold.attemptGeneration,
      now: Date.now(),
      ttlMs: WORLD_CAPABILITY_TTL_MS,
      view: hold.view,
    });
    const result = await this.#run([...timeoutArgv(timeoutMs), CODE_KEEPER_CONTROL, "--world-save"], {
      cwd: "/",
      env: { STELLA_WORLD_ORIGIN: origin, STELLA_WORLD_NAME: hold.worldName, STELLA_WORLD_CAPABILITY: capability,
        ...(backgroundSave ? { STELLA_BACKGROUND_SAVE: "1" } : {}) },
    });
    if (result.success) return undefined;
    const answer = (() => {
      try {
        return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as { error?: unknown };
      } catch {
        return undefined;
      }
    })();
    return (
      (typeof answer?.error === "string" ? answer.error : "") ||
      result.stderr.trim().slice(-500) ||
      `The save exited with ${result.exitCode}.`
    );
  }

  async #checkUnsavedHold(hold: StoredUnsavedHold): Promise<void> {
    const kv = this.ctx.storage.kv;
    const current = () => {
      const now = kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
      return now !== undefined && now.since === hold.since && now.generation === hold.generation ? now : undefined;
    };
    const later = (next: Partial<StoredUnsavedHold> = {}) => {
      const latest = current();
      if (!latest) return;
      const attempts = latest.attempts + 1;
      kv.put(UNSAVED_HOLD_KEY, {
        ...latest,
        ...next,
        attempts,
        checkAt: (() => {
          const next = Date.now() + UNSAVED_RETRY_MS[Math.min(attempts, UNSAVED_RETRY_MS.length - 1)]!;
          return latest.until > Date.now() ? Math.min(latest.until, next) : next;
        })(),
      });
    };
    if (!this.ctx.container?.running) {
      if (await this.#tellUnsaved(hold, "lost")) {
        await this.#endUnsavedHold(hold);
        this.#logUnsaved("error", "unsaved_hold_container_gone", hold);
      } else {
        later();
      }
      return;
    }
    if (this.#newerSession(hold.generation) || this.#inflight > 0) {
      later();
      return;
    }
    if (Date.now() >= hold.until) {
      await this.#preserveUnsaved(hold);
      return;
    }
    if (hold.backgroundSave) {
      const outcome = await this.#saveBackgroundOutput(hold).catch(() => "later" as const);
      if (!current()) return;
      if (outcome === "later") {
        this.#logUnsaved("warn", "background_save_retry", hold, { attempts: hold.attempts + 1 });
        if (hold.attempts >= 2) await this.#preserveUnsaved(hold);
        else later();
        return;
      }
      if (outcome === "gone" && (hold.worldError || hold.driveError)) {
        later({ backgroundSave: undefined });
        return;
      }
      this.#logUnsaved("info", "background_save_finished", hold, { outcome });
      await this.#endUnsavedHold(hold);
      this.#releaseAfterUnsaved();
      if (outcome === "saved" && (hold.worldError || hold.driveError)) await this.#tellUnsaved(hold, "saved").catch(() => false);
      return;
    }
    let worldError = hold.worldError;
    if (worldError) {
      worldError = await this.#retryUnsavedWorld(hold).catch((error: unknown) => errorText(error));
      if (!current()) return;
      this.#logUnsaved(worldError ? "warn" : "info", worldError ? "unsaved_hold_retry_failed" : "unsaved_hold_world_saved", hold, {
        attempts: hold.attempts + 1,
        ...(worldError ? { error: worldError.slice(0, 500) } : {}),
      });
    }
    if (!worldError && !hold.driveError) {
      if (await this.#tellUnsaved(hold, "saved")) {
        await this.#endUnsavedHold(hold);
        this.#releaseAfterUnsaved();
      } else {
        later({ worldError: undefined });
      }
      return;
    }
    later(worldError ? { worldError } : { worldError: undefined });
  }

  async #recoverySnapshot(name: string): Promise<ContainerSnapshot> {
    const container = this.#container;
    const snapshot = await raceWithDeadline(
      () => container.snapshotContainer({ name }),
      60_000,
      () => { throw new Error("Saving the workspace disk timed out."); },
    );
    return {
      id: snapshot.id, size: snapshot.size, image: container.images.sandbox!,
      takenAt: Date.now(), sandbox: this.ctx.id.toString(),
    };
  }

  async #preserveUnsaved(hold: StoredUnsavedHold, budget = false): Promise<void> {
    const kv = this.ctx.storage.kv;
    const container = this.ctx.container;
    let kept = false;
    let failure = "";
    if (container?.running) {
      try {
        const snapshot = await this.#recoverySnapshot("stella-unsaved");
        kv.put(UNSAVED_SNAPSHOT_KEY, { ...snapshot, hold } satisfies StoredUnsavedSnapshot);
        await this.ctx.storage.sync();
        kept = true;
      } catch (error) {
        failure = errorText(error);
      }
    }
    const tried = (hold.snapshotAttempts ?? 0) + 1;
    const draining = kv.get<ContainerMeter>(METER_KEY);
    if (!kept && budget && container?.running && draining?.saveUntil !== undefined &&
        (draining.saveAttempts ?? 0) < UNSAVED_SNAPSHOT_ATTEMPTS) {
      throw new Error(`The cloud workspace could not be preserved: ${failure}`);
    }
    if (!kept && !budget && container?.running && tried < UNSAVED_SNAPSHOT_ATTEMPTS) {
      this.#logUnsaved("warn", "unsaved_hold_snapshot_failed", hold, { message: failure.slice(0, 500), tried });
      const latest = kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
      if (latest && latest.since === hold.since) {
        kv.put(UNSAVED_HOLD_KEY, { ...latest, snapshotAttempts: tried, checkAt: Date.now() + UNSAVED_RETRY_MS[1] });
      }
      return;
    }
    this.#logUnsaved(kept ? "warn" : "error", kept ? "unsaved_hold_kept_in_snapshot" : "unsaved_hold_lost", hold, {
      ...(budget ? { budget: true } : {}),
      ...(failure ? { message: failure.slice(0, 500) } : {}),
    });
    await this.#tellUnsaved(hold, kept ? "kept" : "lost").catch(() => false);
    await this.#endUnsavedHold(hold);
    if (!budget) this.#releaseAfterUnsaved();
  }

  async #unsavedLostToFreshStart(): Promise<void> {
    const hold = this.ctx.storage.kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
    if (!hold) return;
    this.#logUnsaved("error", "unsaved_hold_container_gone", hold, { freshStart: true });
    await this.#tellUnsaved(hold, "lost").catch(() => false);
    await this.#endUnsavedHold(hold);
  }

  async #afterUnsavedRestore(stored: StoredUnsavedSnapshot, restored: boolean): Promise<void> {
    const kv = this.ctx.storage.kv;
    kv.delete(UNSAVED_SNAPSHOT_KEY);
    if (!restored) {
      this.#logUnsaved("error", "unsaved_snapshot_restore_failed", stored.hold, { snapshotId: stored.id });
      await this.#tellUnsaved(stored.hold, "lost").catch(() => false);
      return;
    }
    const now = Date.now();
    kv.put(UNSAVED_HOLD_KEY, {
      ...stored.hold,
      until: now + UNSAVED_HOLD_MAX_MS,
      checkAt: now + UNSAVED_RETRY_MS[0],
      attempts: 0,
      generation: kv.get<number>(SESSION_GENERATION_KEY) ?? 0,
    } satisfies StoredUnsavedHold);
    this.#logUnsaved("info", "unsaved_snapshot_restored", stored.hold, { snapshotId: stored.id });
  }

  #holdIsCurrent(hold: StoredBackgroundHold): boolean {
    const current = this.ctx.storage.kv.get<StoredBackgroundHold>(BACKGROUND_HOLD_KEY);
    return (
      current !== undefined &&
      current.since === hold.since &&
      current.incarnation === hold.incarnation &&
      current.revision === hold.revision
    );
  }

  #registerBackgroundHold(work: SandboxBackgroundHold, now: number): boolean {
    const kv = this.ctx.storage.kv;
    const settled = kv.get<BackgroundSettlement>(BACKGROUND_SETTLED_KEY);
    if (
      settled &&
      settled.threadId === work.threadId &&
      settled.incarnation === work.incarnation &&
      settled.revision >= work.revision
    ) {
      kv.delete(BACKGROUND_SETTLED_KEY);
      return false;
    }
    kv.delete(BACKGROUND_SETTLED_KEY);
    kv.put(BACKGROUND_HOLD_KEY, {
      ...work,
      since: now,
      until: now + BACKGROUND_HOLD_MAX_MS,
      checkAt: now + BACKGROUND_HOLD_CHECK_MS,
    } satisfies StoredBackgroundHold);
    return true;
  }

  // Transfer the existing slot to the save alarm before acknowledging the last exit. No agent turn is required.
  #stageBackgroundSave(work: SandboxBackgroundHold, generation: number, since = Date.now()): boolean {
    if (!work.save || !this.ctx.container?.running) return false;
    const kv = this.ctx.storage.kv;
    if (generation !== (kv.get<number>(SESSION_GENERATION_KEY) ?? 0)) return false;
    const previous = kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
    if (previous && previous.holder !== work.holder) return false;
    const now = Date.now();
    const until = previous?.until ?? now + UNSAVED_HOLD_MAX_MS;
    kv.put(UNSAVED_HOLD_KEY, {
      ...previous,
      ...work.save,
      ownerId: work.ownerId, ownerGeneration: work.ownerGeneration, threadId: work.threadId,
      sandboxId: work.sandboxId, holder: work.holder,
      since: previous?.since ?? now, until, generation, attempts: previous?.attempts ?? 0,
      checkAt: now + RELEASE_DELAY_MS,
      backgroundSave: since,
    } satisfies StoredUnsavedHold);
    kv.put(STOP_DUE_KEY, until + WARM_WINDOW_MS);
    return true;
  }

  async #saveBackgroundOutput(hold: StoredUnsavedHold): Promise<"saved" | "gone" | "later"> {
    const statuses = (await this.#gate(hold.ownerId).ownerInternal({
      name: "agentThreads.statuses",
      args: { ownerGeneration: hold.ownerGeneration, threadIds: [hold.threadId] },
      ownerGeneration: hold.ownerGeneration,
    })) as RpcResponse<Array<{ status?: string }>>;
    if (!statuses.ok) return statuses.error.code === "NOT_FOUND" || statuses.error.code === "CONFLICT" ? "gone" : "later";
    if (!statuses.value.some(({ status }) => status && status !== "canceled")) return "gone";
    const kv = this.ctx.storage.kv;
    if (this.#agentStop.current || this.#stopping.current || this.#inflight || this.#heldForBackground() ||
        hold.generation !== (kv.get<number>(SESSION_GENERATION_KEY) ?? 0) ||
        kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY)?.since !== hold.since) return "later";
    // putSession waits on the same slot: a later turn must not lose its Drive link to this final flush.
    await this.#agentStop.hold(withInfrastructureDeadline((async () => {
      const { saveBackgroundDrive } = await import("./background-drive-save.js");
      const [world, drive] = await Promise.allSettled([
        this.#retryUnsavedWorld(hold, AGENT_STOP_SAVE_TIMEOUT_MS, true),
        saveBackgroundDrive(this.env, this.#container, { ...hold, since: hold.backgroundSave ?? hold.since }, AGENT_STOP_SAVE_TIMEOUT_MS),
      ]);
      if (world.status === "rejected" || world.value || drive.status === "rejected") throw new Error("Background output save did not complete.");
    })(), AGENT_STOP_SAVE_TIMEOUT_MS + 10_000, "Background save timed out."));
    return "saved";
  }
  async #endBackgroundHold(hold: StoredBackgroundHold, save = false): Promise<void> {
    if (this.#holdIsCurrent(hold)) {
      this.ctx.storage.kv.delete(BACKGROUND_HOLD_KEY);
      if (save && this.#stageBackgroundSave(hold, this.ctx.storage.kv.get<number>(STOP_GENERATION_KEY) ?? 0, hold.since)) return;
    }
    await this.#gate(hold.ownerId)
      .releaseAgentContainer({ sandboxId: hold.sandboxId, holder: hold.holder })
      .catch(() => undefined);
  }

  async settleBackgroundHold(threadId: string, fence: { incarnation: string; revision: number }): Promise<void> {
    const kv = this.ctx.storage.kv;
    const hold = kv.get<StoredBackgroundHold>(BACKGROUND_HOLD_KEY);
    if (hold && hold.threadId === threadId && hold.incarnation === fence.incarnation) {
      if (fence.revision < hold.revision) return;
      await this.#endBackgroundHold(hold, true);
      this.#releaseAfterBackground();
      await this.#armAlarm();
      return;
    }
    const settled = kv.get<BackgroundSettlement>(BACKGROUND_SETTLED_KEY);
    if (
      settled &&
      settled.threadId === threadId &&
      settled.incarnation === fence.incarnation &&
      settled.revision >= fence.revision
    ) {
      return;
    }
    kv.put(BACKGROUND_SETTLED_KEY, { threadId, ...fence } satisfies BackgroundSettlement);
  }

  #releaseAfterBackground(): void {
    const kv = this.ctx.storage.kv;
    if (!kv.get<boolean>(STOP_PENDING_KEY) || !this.ctx.container?.running || this.#held()) return;
    const snapshotDue = Date.now() + RELEASE_DELAY_MS;
    kv.delete(RELEASE_ATTEMPTS_KEY);
    kv.delete(STOP_ATTEMPTS_KEY);
    kv.put(RELEASE_DUE_KEY, snapshotDue);
    kv.put(STOP_DUE_KEY, snapshotDue + WARM_WINDOW_MS);
  }

  async #tellBackgroundStopped(work: SandboxBackgroundHold, reason: "restart" | "limit"): Promise<boolean> {
    const response = (await this.#gate(work.ownerId).ownerInternal({
      name: "agentThreads.backgroundWake",
      args: {
        ownerGeneration: work.ownerGeneration,
        threadId: work.threadId,
        eventId: work.restartEventId,
        text: stoppedBackgroundWorkText(work.commands, reason),
      },
      ownerGeneration: work.ownerGeneration,
    })) as RpcResponse<unknown>;
    return response.ok || response.error.code === "NOT_FOUND";
  }

  async #checkBackgroundHold(hold: StoredBackgroundHold): Promise<void> {
    const kv = this.ctx.storage.kv;
    const log = (event: string, fields: Record<string, unknown> = {}) =>
      console.log(
        JSON.stringify({ level: "info", event, sandbox: this.ctx.id.toString().slice(0, 12), threadId: hold.threadId, ...fields }),
      );
    const retry = () => {
      if (this.#holdIsCurrent(hold)) kv.put(BACKGROUND_HOLD_KEY, { ...hold, checkAt: Date.now() + BACKGROUND_HOLD_RETRY_MS });
    };
    if (!this.ctx.container?.running) {
      if (await this.#tellBackgroundStopped(hold, "restart")) {
        await this.#endBackgroundHold(hold);
        log("background_hold_container_gone");
      } else {
        retry();
      }
      return;
    }
    if (Date.now() >= hold.until) {
      await this.#agentStop.hold(withInfrastructureDeadline(this.#stopKeeperWork(hold.threadId), 40_000, "Keeper stop timed out."));
      if (!this.#holdIsCurrent(hold)) return;
      if (await this.#tellBackgroundStopped(hold, "limit")) {
        if (!this.#holdIsCurrent(hold)) return;
        await this.#endBackgroundHold(hold, true);
        this.#releaseAfterBackground();
        log("background_hold_limit");
      } else {
        retry();
      }
      return;
    }
    const statuses = (await this.#gate(hold.ownerId).ownerInternal({
      name: "agentThreads.statuses",
      args: { ownerGeneration: hold.ownerGeneration, threadIds: [hold.threadId] },
      ownerGeneration: hold.ownerGeneration,
    })) as RpcResponse<Array<{ threadId?: string; status?: string }>>;
    if (!this.#holdIsCurrent(hold)) return;
    const gone = statuses.ok
      ? !statuses.value.some((row) => row.status !== undefined && row.status !== "canceled")
      : statuses.error.code === "NOT_FOUND" || statuses.error.code === "CONFLICT";
    if (gone) {
      await this.#stopKeeperWork(hold.threadId);
      if (!this.#holdIsCurrent(hold)) return;
      await this.#endBackgroundHold(hold);
      this.#releaseAfterBackground();
      log("background_hold_task_stopped");
      return;
    }
    kv.put(BACKGROUND_HOLD_KEY, { ...hold, checkAt: Math.min(hold.until, Date.now() + BACKGROUND_HOLD_CHECK_MS) });
  }

  async #stopKeeperWork(threadId: string): Promise<void> {
    if (!this.ctx.container?.running) return;
    const result = await this.#run(
      [...timeoutArgv(30_000), CODE_KEEPER_CONTROL, "--code-keeper-control", "stop", threadId],
      { cwd: "/" },
    ).catch((error: unknown) => ({ success: false, stderr: errorText(error) }) as const);
    if (!result.success) {
      console.log(
        JSON.stringify({
          level: "warn",
          event: "background_hold_stop_failed",
          sandbox: this.ctx.id.toString().slice(0, 12),
          message: String(("stderr" in result ? result.stderr : "") ?? "").slice(0, 500),
        }),
      );
    }
  }

  #newerSession(generation: number): boolean {
    for (const [, config] of this.ctx.storage.kv.list<SandboxSessionConfig>({ prefix: SESSION_PREFIX })) {
      if ((config?.generation ?? 0) > generation) return true;
    }
    return false;
  }

  #clearPendingStop(): void {
    const kv = this.ctx.storage.kv;
    kv.delete(STOP_PENDING_KEY);
    kv.delete(STOP_DUE_KEY);
    kv.delete(STOP_GENERATION_KEY);
    kv.delete(STOP_ATTEMPTS_KEY);
  }

  #clearPendingRelease(): void {
    const kv = this.ctx.storage.kv;
    kv.delete(RELEASE_DUE_KEY);
    kv.delete(RELEASE_ATTEMPTS_KEY);
  }

  async #beginReleaseStep(step: "snapshot" | "stop"): Promise<number | null> {
    const kv = this.ctx.storage.kv;
    const [dueKey, attemptsKey] =
      step === "snapshot" ? [RELEASE_DUE_KEY, RELEASE_ATTEMPTS_KEY] : [STOP_DUE_KEY, STOP_ATTEMPTS_KEY];
    const attempt = kv.get<number>(attemptsKey) ?? 0;
    if (attempt > 0) {
      console.log(
        JSON.stringify({
          level: attempt >= RELEASE_STEP_RETRY_MS.length ? "error" : "warn",
          event: attempt >= RELEASE_STEP_RETRY_MS.length ? "sandbox_release_step_abandoned" : "sandbox_release_step_retried",
          sandbox: this.ctx.id.toString().slice(0, 12),
          step,
          attempts: attempt,
        }),
      );
    }
    if (attempt >= RELEASE_STEP_RETRY_MS.length) {
      if (step === "snapshot") this.#clearPendingRelease();
      else this.#clearPendingStop();
      return null;
    }
    const retryAt = Date.now() + RELEASE_STEP_RETRY_MS[attempt]!;
    kv.put(attemptsKey, attempt + 1);
    kv.put(dueKey, retryAt);
    await this.ctx.storage.sync();
    return retryAt;
  }

  async #armAlarm(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const releaseDue = kv.get<number>(RELEASE_DUE_KEY);
    const stopDue = kv.get<boolean>(STOP_PENDING_KEY) ? kv.get<number>(STOP_DUE_KEY) : undefined;
    const steps = [
      releaseDue,
      stopDue === undefined ? undefined : Math.max(stopDue, releaseDue ?? stopDue),
      kv.get<number>(CAP_DUE_KEY),
      kv.get<StoredBackgroundHold>(BACKGROUND_HOLD_KEY)?.checkAt,
      kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY)?.checkAt,
      kv.get<ContainerMeter>(METER_KEY) ||
      kv.get<unknown[]>(METER_CLOSING_KEY)?.length ||
      kv.get<string>(ADOPTING_KEY) !== undefined ||
      kv.get<ContainerMeter>(ADOPTING_HOLD_KEY) !== undefined
        ? kv.get<number>(METER_DUE_KEY) ?? Date.now() + METER_TICK_MS
        : undefined,
    ].filter((due): due is number => due !== undefined);
    if (steps.length === 0) return;
    const due = Math.min(...steps);
    if (this.#armedAlarm !== undefined && this.#armedAlarm !== null && this.#armedAlarm <= due) {
      return;
    }
    const alarm =
      this.#armedAlarm !== undefined ? this.#armedAlarm : await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > due) {
      await this.ctx.storage.setAlarm(due);
      this.#armedAlarm = due;
    } else {
      this.#armedAlarm = alarm;
    }
  }

  async alarm(): Promise<void> {
    this.#armedAlarm = null;
    const kv = this.ctx.storage.kv;
    const snapshotDue = kv.get<number>(RELEASE_DUE_KEY);
    const snapshotStep =
      snapshotDue !== undefined && snapshotDue <= Date.now() && this.ctx.container?.running
        ? await this.#beginReleaseStep("snapshot")
        : null;
    if (snapshotStep !== null) {
      const saved = await this.#snapshotReleased().then(
        () => true,
        (error: unknown) => {
          console.log(
            JSON.stringify({
              level: "error",
              event: "sandbox_snapshot_failed",
              sandbox: this.ctx.id.toString().slice(0, 12),
              message: errorText(error),
            }),
          );
          return false;
        },
      );
      if (saved && kv.get<number>(RELEASE_DUE_KEY) === snapshotStep) this.#clearPendingRelease();
    }
    const hold = kv.get<StoredBackgroundHold>(BACKGROUND_HOLD_KEY);
    if (hold && (hold.checkAt <= Date.now() + ALARM_COALESCE_WINDOW_MS || hold.until <= Date.now())) {
      await this.#checkBackgroundHold(hold).catch((error: unknown) => {
        console.log(
          JSON.stringify({
            level: "error",
            event: "background_hold_check_failed",
            sandbox: this.ctx.id.toString().slice(0, 12),
            message: errorText(error),
          }),
        );
        const current = kv.get<StoredBackgroundHold>(BACKGROUND_HOLD_KEY);
        if (current) kv.put(BACKGROUND_HOLD_KEY, { ...current, checkAt: Date.now() + BACKGROUND_HOLD_RETRY_MS });
      });
    }
    const unsaved = kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
    if (unsaved && unsaved.checkAt <= Date.now() + ALARM_COALESCE_WINDOW_MS) {
      await this.#checkUnsavedHold(unsaved).catch((error: unknown) => {
        this.#logUnsaved("error", "unsaved_hold_check_failed", unsaved, { message: errorText(error) });
        const current = kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
        if (current) kv.put(UNSAVED_HOLD_KEY, { ...current, checkAt: Date.now() + UNSAVED_RETRY_MS[0] });
      });
    }
    const stopDue = kv.get<number>(STOP_DUE_KEY);
    if (stopDue !== undefined && stopDue <= Date.now() && kv.get<number>(RELEASE_DUE_KEY) === undefined) {
      const generation = kv.get<number>(STOP_GENERATION_KEY) ?? 0;
      if (!kv.get<boolean>(STOP_PENDING_KEY) || !this.ctx.container?.running || this.#newerSession(generation)) {
        this.#clearPendingStop();
      } else {
        const stopStep = await this.#beginReleaseStep("stop");
        if (stopStep !== null) {
          await this.#stopReleased();
          if (kv.get<number>(STOP_DUE_KEY) === stopStep && !this.ctx.container?.running) this.#clearPendingStop();
        }
      }
    }
    const meterDue = kv.get<number>(METER_DUE_KEY);
    if (meterDue === undefined || meterDue <= Date.now() + ALARM_COALESCE_WINDOW_MS) {
      await this.#meterTick().catch((error: unknown) => {
        console.log(
          JSON.stringify({
            level: "error",
            event: "container_meter_tick_failed",
            sandbox: this.ctx.id.toString().slice(0, 12),
            message: errorText(error),
          }),
        );
        kv.put(METER_DUE_KEY, Date.now() + METER_TICK_MS);
      });
    }
    const capDue = kv.get<number>(CAP_DUE_KEY);
    if (capDue !== undefined && capDue <= Date.now() + ALARM_COALESCE_WINDOW_MS) {
      await this.#capTick().catch((error: unknown) => {
        console.log(
          JSON.stringify({
            level: "error",
            event: "container_cap_renew_failed",
            sandbox: this.ctx.id.toString().slice(0, 12),
            message: errorText(error),
          }),
        );
        kv.put(CAP_DUE_KEY, Date.now() + CAP_RENEW_EVERY_MS);
      });
    }
    if (!this.ctx.container?.running) {
      this.#clearPendingRelease();
      this.#clearPendingStop();
    }
    await this.#armAlarm();
  }

  #alignedCapDue(now: number): number {
    const meterDue = this.ctx.storage.kv.get<number>(METER_DUE_KEY);
    if (meterDue !== undefined && meterDue > now && meterDue <= now + CAP_RENEW_EVERY_MS) {
      return meterDue;
    }
    return now + CAP_RENEW_EVERY_MS;
  }

  async #admitCapLease(sandbox: string, spare = false): Promise<void> {
    const lease = await admitContainerStart(this.env, sandbox, Date.now(), { spare });
    if (lease === null) return;
    const kv = this.ctx.storage.kv;
    kv.put(CAP_LEASE_KEY, lease);
    kv.put(CAP_DUE_KEY, this.#alignedCapDue(Date.now()));
    await this.#armAlarm();
  }

  async #scheduleCapRenewal(): Promise<void> {
    if (!containerCapsEnabled(this.env)) return;
    const kv = this.ctx.storage.kv;
    if (kv.get<number>(CAP_DUE_KEY) !== undefined) return;
    kv.put(CAP_DUE_KEY, Date.now());
    await this.#armAlarm();
  }

  async #settleCapLease(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const lease = kv.get<number>(CAP_LEASE_KEY);
    if (lease !== undefined) kv.delete(CAP_LEASE_KEY);
    if (kv.get(CAP_DUE_KEY) !== undefined) kv.delete(CAP_DUE_KEY);
    await settleContainer(this.env, this.ctx.id.toString(), Date.now(), lease).catch(() => undefined);
  }

  async #capTick(): Promise<void> {
    const kv = this.ctx.storage.kv;
    if (!containerCapsEnabled(this.env)) {
      if (kv.get(CAP_DUE_KEY) !== undefined) kv.delete(CAP_DUE_KEY);
      if (kv.get(CAP_LEASE_KEY) !== undefined) kv.delete(CAP_LEASE_KEY);
      return;
    }
    await this.#booting.drained();
    if (!this.ctx.container?.running) {
      if (kv.get<number>(CAP_LEASE_KEY) !== undefined) await this.#settleCapLease();
      else if (kv.get(CAP_DUE_KEY) !== undefined) kv.delete(CAP_DUE_KEY);
      return;
    }
    const boot = kv.get<SandboxBoot>("boot");
    const idleMs = boot ? resolvedIdleTimeoutMs(boot) : DEFAULT_IDLE_TIMEOUT_MS;
    if (this.#inflight === 0 && Date.now() - this.#lastActiveAt >= idleMs && !this.#held()) {
      await this.#stopReleased("idle");
      if (!this.ctx.container?.running) {
        if (kv.get(CAP_DUE_KEY) !== undefined) kv.delete(CAP_DUE_KEY);
        return;
      }
    }
    const sandbox = this.ctx.id.toString();
    const lease = kv.get<number>(CAP_LEASE_KEY);
    const held = await renewContainerLease(this.env, sandbox, lease);
    if (held === null) {
      if (kv.get(CAP_DUE_KEY) !== undefined) kv.delete(CAP_DUE_KEY);
      return;
    }
    if (!this.ctx.container?.running) {
      if (kv.get<number>(CAP_LEASE_KEY) === lease) kv.delete(CAP_LEASE_KEY);
      if (kv.get(CAP_DUE_KEY) !== undefined) kv.delete(CAP_DUE_KEY);
      await settleContainer(this.env, sandbox, Date.now(), held);
      return;
    }
    if (kv.get<number>(CAP_LEASE_KEY) === lease && held !== lease) kv.put(CAP_LEASE_KEY, held);
    kv.put(CAP_DUE_KEY, this.#alignedCapDue(Date.now()));
  }

  async #active<T>(work: () => Promise<T>): Promise<T> {
    this.#inflight += 1;
    this.#touch();
    try {
      return await work();
    } finally {
      this.#inflight -= 1;
      this.#touch();
    }
  }

  // An alarm counts as Durable Object activity and restarts the platform's inactivity timeout.
  #touch(): void {
    const now = Date.now();
    this.#lastActiveAt = now;
    if (now - this.#lastActiveWritten < LAST_ACTIVE_WRITE_EVERY_MS) return;
    this.#lastActiveWritten = now;
    this.ctx.storage.kv.put(LAST_ACTIVE_KEY, now);
  }

  #throwIfBudgetStopped(): void {
    const message = this.ctx.storage.kv.get<string>(BUDGET_STOP_KEY);
    if (message) throw containerBudgetError(message);
  }

  #gate(owner: string) {
    return ownerGateStub(this.env.OWNER_GATES, owner);
  }

  #meterLog(event: string, fields: Record<string, unknown>): void {
    console.log(
      JSON.stringify({
        level: event.endsWith("_failed") ? "error" : "info",
        event,
        sandbox: this.ctx.id.toString().slice(0, 12),
        ...fields,
      }),
    );
  }

  async #readCpu(): Promise<number | undefined> {
    if (!this.ctx.container?.running) return undefined;
    try {
      const result = await this.#run(CPU_READ_COMMAND);
      return result.success ? parseCpuUsec(result.stdout) : undefined;
    } catch {
      return undefined;
    }
  }

  async #openMeter(
    boot: SandboxBoot,
    options: { flushClosing?: boolean } = {},
  ): Promise<void> {
    const kv = this.ctx.storage.kv;
    const stale = kv.get<ContainerMeter>(METER_KEY);
    if (stale) {
      await this.#closeMeter(this.#lostStopTime(stale), undefined, "succeeded", {
        flush: options.flushClosing !== false,
      });
    }
    if (options.flushClosing !== false) {
      await this.#flushClosing();
    }
    if (!boot.owner) {
      this.#meterLog("container_meter_unowned", { workload: boot.workload });
      return;
    }
    const now = Date.now();
    const meter: ContainerMeter = {
      owner: boot.owner,
      size: boot.size,
      run: crypto.randomUUID(),
      startedAt: now,
      settledThrough: now,
      seq: 0,
      lastSeenAt: now,
      phase: "reserved",
      ...(boot.spare ? { absorbed: true as const } : {}),
    };
    if (meter.absorbed) {
      kv.put(METER_KEY, meter);
      kv.put(METER_DUE_KEY, now + METER_TICK_MS);
      await this.#armAlarm();
      return;
    }
    kv.put(METER_KEY, { ...meter, phase: "requesting" } satisfies ContainerMeter);
    kv.put(METER_DUE_KEY, now + METER_TICK_MS);
    await this.#armAlarm();
    await this.ctx.storage.sync();
    const hold = await this.#gate(boot.owner)
      .reserveSpend({
        id: meterReservationId(meter),
        ...containerHold(boot.size, now),
        requireCloudSandbox: true,
      })
      .catch(async (error: unknown) => {
        await this.#closeMeter(now, undefined, "aborted");
        throw error;
      });
    if (!hold.reserved) {
      await this.#closeMeter(now, undefined, "aborted");
      const message = refusalMessage(hold, boot.size);
      this.#meterLog("container_start_refused", { instanceSize: boot.size, plan: hold.plan, message });
      throw containerBudgetError(message);
    }
    kv.delete(BUDGET_STOP_KEY);
    kv.put(METER_KEY, meter);
  }

  #meterStarting(): void {
    const kv = this.ctx.storage.kv;
    const meter = kv.get<ContainerMeter>(METER_KEY);
    if (meter?.phase !== "reserved") return;
    const now = Date.now();
    const { phase: _reserved, ...running } = meter;
    kv.put(METER_KEY, { ...running, startedAt: now, settledThrough: now, lastSeenAt: now } satisfies ContainerMeter);
  }

  async #freshBootBaseline(): Promise<void> {
    const meter = this.ctx.storage.kv.get<ContainerMeter>(METER_KEY);
    if (!meter) return;
    if (!this.ctx.container?.running) return;
    const result = await this.#run(["head", "-q", "-n", "1", "/proc/stat", "/proc/uptime"]).catch(() => null);
    if (!result?.success) return;
    const [statLine = "", uptimeLine = ""] = result.stdout.split("\n");
    const reading = parseCpuUsec(statLine);
    if (reading === undefined) return;
    const uptime = Number(uptimeLine.trim().split(/\s+/u)[0]);
    const freshBoot = Number.isFinite(uptime) && uptime <= (Date.now() - meter.startedAt) / 1000 + 30;
    this.#meterBaseline({ handoffCpuUsec: freshBoot ? 0 : reading });
  }

  #meterBaseline(at: { handoffCpuUsec: number | undefined }): void {
    const kv = this.ctx.storage.kv;
    const meter = kv.get<ContainerMeter>(METER_KEY);
    if (!meter) return;
    const { cpuUsec: _previous, ...rest } = meter;
    kv.put(METER_KEY, at.handoffCpuUsec === undefined ? rest : { ...rest, cpuUsec: at.handoffCpuUsec });
  }

  #meterLive(meter: ContainerMeter): boolean {
    const live = this.ctx.storage.kv.get<ContainerMeter>(METER_KEY);
    return live?.run === meter.run && live.seq === meter.seq;
  }

  #lostStopTime(meter: ContainerMeter): number {
    const now = Date.now();
    return Math.max(meter.settledThrough, Math.min(now, meter.lastSeenAt + (now - meter.lastSeenAt) / 2));
  }

  async #closeMeter(
    until: number,
    cpuUsec: number | undefined,
    outcome: CostOutcome,
    options: { flush?: boolean } = {},
  ): Promise<void> {
    const kv = this.ctx.storage.kv;
    const meter = kv.get<ContainerMeter>(METER_KEY);
    if (!meter) return;
    const closing = kv.get<ClosingMeter[]>(METER_CLOSING_KEY) ?? [];
    const sentThrough = meter.pending?.through ?? meter.settledThrough;
    closing.push(
      meterNeverStarted(meter)
        ? { meter, until: meter.settledThrough, outcome: "aborted" }
        : { meter, until: Math.max(until, sentThrough), ...(cpuUsec === undefined ? {} : { cpuUsec }), outcome },
    );
    kv.put(METER_CLOSING_KEY, closing);
    kv.delete(METER_KEY);
    if (options.flush !== false) await this.#flushClosing();
  }

  #replaceClosing(entry: ClosingMeter): void {
    const kv = this.ctx.storage.kv;
    const closing = kv.get<ClosingMeter[]>(METER_CLOSING_KEY) ?? [];
    const at = closing.findIndex((candidate) => candidate.meter.run === entry.meter.run);
    if (at < 0) return;
    closing[at] = entry;
    kv.put(METER_CLOSING_KEY, closing);
  }

  async #flushClosing(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const closing = kv.get<ClosingMeter[]>(METER_CLOSING_KEY);
    if (!closing?.length) return;
    const settled = new Set<string>();
    for (const listed of closing) {
      let entry = listed;
      try {
        if (meterNeverStarted(entry.meter)) {
          if (!entry.meter.absorbed) {
            await this.#gate(entry.meter.owner).cancelSpend(meterReservationId(entry.meter));
          }
          this.#meterLog("container_meter_released", { run: entry.meter.run, ...(entry.meter.absorbed ? { absorbed: true } : {}) });
          settled.add(entry.meter.run);
          continue;
        }
        let charge: MeterCharge;
        let charged: boolean;
        while (true) {
          const replay = entry.meter.pending !== undefined;
          if (entry.meter.pending) {
            charge = entry.meter.pending;
          } else {
            charge = journalCharge(entry.meter, entry.until, entry.cpuUsec, entry.outcome, true);
            entry = { ...entry, meter: { ...entry.meter, pending: charge } };
            this.#replaceClosing(entry);
            await this.ctx.storage.sync();
          }
          const result = await this.#gate(entry.meter.owner).settleSpend(chargeRequest(entry.meter, charge, replay));
          charged = result.charged;
          if (charge.final) break;
          entry = { ...entry, meter: advancedMeter(entry.meter, charge) };
          this.#replaceClosing(entry);
        }
        this.#meterLog("container_meter_closed", {
          run: entry.meter.run,
          ...(entry.meter.absorbed ? { absorbed: true } : {}),
          instanceType: charge.cost.sku,
          ranSeconds: Math.round((charge.through - entry.meter.startedAt) / 1000),
          intervalSeconds: charge.cost.quantity?.seconds,
          cpuSeconds: charge.cost.quantity?.cpuSeconds,
          basis: charge.cost.basis,
          chargedMicroCents: charged ? charge.chargeMicroCents : 0,
          outcome: charge.outcome,
        });
        settled.add(entry.meter.run);
      } catch (error) {
        this.#meterLog("container_meter_settle_failed", { run: entry.meter.run, message: errorText(error) });
      }
    }
    const left = (kv.get<ClosingMeter[]>(METER_CLOSING_KEY) ?? []).filter((entry) => !settled.has(entry.meter.run));
    if (left.length) {
      kv.put(METER_CLOSING_KEY, left);
      if (kv.get<number>(METER_DUE_KEY) === undefined) kv.put(METER_DUE_KEY, Date.now() + METER_TICK_MS);
    } else {
      kv.delete(METER_CLOSING_KEY);
    }
  }

  async #meterTick(): Promise<void> {
    const kv = this.ctx.storage.kv;
    await this.#flushClosing();
    await this.#booting.settled();
    if (
      kv.get<string>(ADOPTING_KEY) !== undefined ||
      kv.get<ContainerMeter>(ADOPTING_HOLD_KEY) !== undefined
    ) {
      await this.#stopUnadopted();
      if (kv.get<ContainerMeter>(METER_KEY) === undefined) {
        if (kv.get(METER_DUE_KEY) !== undefined) kv.delete(METER_DUE_KEY);
        return;
      }
    }
    const meter = kv.get<ContainerMeter>(METER_KEY);
    if (!meter) {
      if (kv.get(METER_DUE_KEY) !== undefined) kv.delete(METER_DUE_KEY);
      return;
    }
    const now = Date.now();
    if (!this.ctx.container?.running) {
      if (kv.get(METER_DUE_KEY) !== undefined) kv.delete(METER_DUE_KEY);
      await this.#closeMeter(this.#lostStopTime(meter), undefined, "succeeded");
      return;
    }
    if (meter.saveUntil !== undefined) {
      if (now < meter.saveUntil) {
        kv.put(METER_DUE_KEY, meter.saveUntil);
        return;
      }
      await this.#stopReleased("budget");
      if (this.#meterLive(meter)) kv.put(METER_DUE_KEY, Date.now() + METER_TICK_MS);
      return;
    }
    const boot = kv.get<SandboxBoot>("boot");
    const idleMs = boot ? resolvedIdleTimeoutMs(boot) : DEFAULT_IDLE_TIMEOUT_MS;
    const lastActive = this.#lastActiveAt;
    if (this.#inflight === 0 && now - lastActive >= idleMs && !this.#held()) {
      if (kv.get(METER_DUE_KEY) !== undefined) kv.delete(METER_DUE_KEY);
      await this.#stopReleased("idle");
      return;
    }
    let current: ContainerMeter = { ...meter, lastSeenAt: now };
    if (meter.pending || now - meter.settledThrough >= METER_SETTLE_EVERY_MS) {
      let charge = meter.pending;
      if (!charge) {
        const cpuUsec = await this.#readCpu();
        if (!this.#meterLive(meter)) return;
        charge = journalCharge(meter, now, cpuUsec, "succeeded", false);
        current = { ...current, pending: charge };
        kv.put(METER_KEY, current);
        await this.ctx.storage.sync();
      }
      const gate = this.#gate(meter.owner);
      await gate.settleSpend(chargeRequest(meter, charge, meter.pending !== undefined));
      if (!this.#meterLive(current)) return;
      current = { ...advancedMeter(current, charge), lastSeenAt: now };
      kv.put(METER_KEY, current);
      if (!current.absorbed) {
        const hold = await gate.reserveSpend({
          id: meterReservationId(meter),
          ...containerHold(meter.size, now),
          requireCloudSandbox: true,
        });
        if (!this.#meterLive(current)) return;
        if (!hold.reserved) {
          // Refuse new tools immediately, but leave the bridge and disk alive for
          // quiesce (world + Drive). A dead executor cannot extend the deadline.
          const message = refusalMessage(hold, meter.size);
          const saveUntil = Date.now() + BUDGET_SAVE_MS;
          kv.put(BUDGET_STOP_KEY, message);
          const generation = kv.get<number>(SESSION_GENERATION_KEY);
          const session = [...kv.list<SandboxSessionConfig>({ prefix: SESSION_PREFIX })]
            .find(([, config]) => config.generation === generation)?.[1];
          kv.put(METER_KEY, {
            ...current, saveUntil,
            ...(session?.saveTarget ? { saveTarget: session.saveTarget } : {}),
            ...(this.#sessionLive() || this.#inflight ? { needsCheckpoint: true } : {}),
          } satisfies ContainerMeter);
          kv.put(METER_DUE_KEY, saveUntil);
          this.#meterLog("container_budget_stop", { run: meter.run, plan: hold.plan, message, saveUntil });
          return;
        }
      }
    } else {
      kv.put(METER_KEY, current);
    }
    const idleDue =
      this.#inflight === 0 && !this.#held() ? lastActive + idleMs + 1_000 : Number.POSITIVE_INFINITY;
    kv.put(METER_DUE_KEY, Math.max(now + 5_000, Math.min(now + METER_TICK_MS, idleDue)));
  }

  async #snapshotReleased(): Promise<void> {
    await this.#booting.settled();
    const container = this.ctx.container;
    if (!container?.running) return;
    const boot = this.ctx.storage.kv.get<SandboxBoot>("boot");
    const world = this.#world(boot);
    try {
      if (this.#snapshotsEnabled && world) {
        const startedAt = Date.now();
        const info = await container.inspect();
        const snapshot = await container.snapshotContainer({
          name: "stella-world",
        });
        await world.recordContainerSnapshot({
          id: snapshot.id,
          size: snapshot.size,
          image: info?.image ?? container.images.sandbox!,
          takenAt: Date.now(),
          sandbox: this.ctx.id.toString(),
        } satisfies ContainerSnapshot, diskClass(boot!.size));
        console.log(
          JSON.stringify({
            level: "info",
            event: "sandbox_snapshot_taken",
            sandbox: this.ctx.id.toString().slice(0, 12),
            sizeBytes: snapshot.size,
            snapshotMs: Date.now() - startedAt,
          }),
        );
      }
    } finally {
      if (boot?.world) await this.#backupDependencies(boot.world, boot.size);
    }
  }

  async #stopReleased(reason: "released" | "idle" | "budget" = "released"): Promise<void> {
    await this.#booting.drained();
    const inFlight = this.#stopping.current;
    if (inFlight) return await inFlight;
    if (!this.ctx.container?.running) return;
    if (reason === "released" && !this.ctx.storage.kv.get<boolean>(STOP_PENDING_KEY)) return;
    await this.#stopping.hold(this.#stopContainer(reason));
  }

  async #stopContainer(reason: "released" | "idle" | "budget"): Promise<void> {
    const cpuUsec = await this.#readCpu();
    if (reason === "idle" && this.#inflight > 0) return;
    const unsaved = this.ctx.storage.kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY);
    if (unsaved && reason !== "budget") {
      this.#logUnsaved("info", "sandbox_stop_waits_for_save", unsaved, { reason });
      await this.#armAlarm();
      return;
    }
    const kv = this.ctx.storage.kv;
    const draining = kv.get<ContainerMeter>(METER_KEY);
    if (draining?.saveUntil !== undefined && (draining.needsCheckpoint || unsaved)) {
      const attempts = (draining.saveAttempts ?? 0) + 1;
      kv.put(METER_KEY, { ...draining, saveAttempts: attempts } satisfies ContainerMeter);
      const target = unsaved ?? draining.saveTarget;
      const worldName = kv.get<SandboxBoot>("boot")?.world;
      // No responsive daemon is needed for this last-chance push. A fresh
      // capability is scoped to the task view recorded by the trusted host.
      const worldError = !unsaved?.backgroundSave && target && worldName && this.#materializedWorld === worldName
        ? await this.#retryUnsavedWorld({ ...target, worldName }, 30_000).catch(errorText)
        : "No materialized workspace to publish";
      if (!worldError) this.#meterLog("container_budget_world_saved", { run: draining.run });
      if (unsaved) {
        if (!worldError && !unsaved.driveError && !unsaved.backgroundSave) {
          await this.#tellUnsaved(unsaved, "saved").catch(() => false);
          await this.#endUnsavedHold(unsaved);
        } else {
          await this.#preserveUnsaved(unsaved, true);
        }
      } else if (worldError && !kv.get(UNSAVED_SNAPSHOT_KEY) && !kv.get(BUDGET_SNAPSHOT_KEY)) {
        // Ordinary release snapshots are optional (off in production). Use
        // the disk copy only if publishing the files independently failed.
        try {
          const snapshot = await this.#recoverySnapshot("stella-budget");
          kv.put(BUDGET_SNAPSHOT_KEY, snapshot);
          await this.ctx.storage.sync();
        } catch (error) {
          this.#meterLog("container_budget_checkpoint_failed", {
            run: draining.run, attempts, worldError: worldError.slice(0, 300), message: errorText(error),
          });
          if (attempts < UNSAVED_SNAPSHOT_ATTEMPTS) throw error;
        }
      }
    } else if (unsaved) {
      await this.#preserveUnsaved(unsaved, true);
    }
    if (this.ctx.storage.kv.get<number>(RELEASE_DUE_KEY) !== undefined) {
      console.log(
        JSON.stringify({
          level: "info",
          event: "sandbox_stop_waits_for_snapshot",
          sandbox: this.ctx.id.toString().slice(0, 12),
          reason,
        }),
      );
      await this.#armAlarm();
      return;
    }
    let failure: string | undefined;
    await this.#container.destroy().catch((error: unknown) => {
      failure = errorText(error);
    });
    if (!failure) {
      this.#clearRuntimeHints();
      await this.#settleCapLease();
      await this.#closeMeter(Date.now(), cpuUsec, reason === "budget" ? "aborted" : "succeeded");
    }
    console.log(
      JSON.stringify({
        level: failure ? "error" : "info",
        event: failure ? "sandbox_container_stop_failed" : "sandbox_container_stopped",
        sandbox: this.ctx.id.toString().slice(0, 12),
        reason,
        ...(failure ? { message: failure } : {}),
      }),
    );
  }

  async #restoreDependencies(
    worldName: string,
    size: SandboxInstanceSize,
    prefetched?: Promise<StoredDependencyBackup | null>,
    freshImage = false,
  ): Promise<void> {
    const world = this.env.WORLDS.getByName(worldName);
    const stored = await (prefetched ?? world.dependencyBackup(diskClass(size), this.ctx.id.toString()).catch(() => null));
    if (!stored) return;
    const startedAt = Date.now();
    try {
      if (!freshImage) {
        await this.#run(["rm", "-rf", "--", DEPENDENCY_RESTORE_ROOT]);
      }
      await this.#dependencyBackups(worldName).restore(stored.record, {
        dir: DEPENDENCY_RESTORE_ROOT,
        signal: AbortSignal.timeout(DEPENDENCY_TRANSFER_TIMEOUT_MS),
      });
      const placed = await this.#run([
        "bash",
        "-c",
        DEPENDENCY_PLACE_TOOL_HOME_SCRIPT,
      ]);
      if (!placed.success) {
        throw new Error(placed.stderr.trim().slice(-500) || "placement failed");
      }
      this.ctx.storage.kv.put(DEPENDENCY_BASELINE_KEY, {
        mark: stored.mark,
        fingerprint: stored.fingerprint,
      } satisfies DependencyBaseline);
      console.log(
        JSON.stringify({
          level: "info",
          event: "sandbox_dependencies_restored",
          sizeBytes: stored.record.size,
          sourceBytes: stored.bytes,
          restoreMs: Date.now() - startedAt,
        }),
      );
    } catch (error) {
      if (
        SandboxBackupError.is(error) &&
        (error.code === "BACKUP_NOT_FOUND" || error.code === "BACKUP_INTEGRITY")
      ) {
        await world
          .forgetDependencyBackup(stored.record.id)
          .catch(() => undefined);
      }
      await this.#run(["rm", "-rf", "--", DEPENDENCY_RESTORE_ROOT]).catch(
        () => undefined,
      );
      console.log(
        JSON.stringify({
          level: "error",
          event: "sandbox_dependencies_restore_failed",
          restoreMs: Date.now() - startedAt,
          message: errorText(error),
        }),
      );
    }
  }

  async #backupDependencies(
    worldName: string,
    size: SandboxInstanceSize,
  ): Promise<void> {
    if (this.ctx.storage.kv.get<SandboxBoot>("boot")?.workload !== "world") {
      return;
    }
    const world = this.env.WORLDS.getByName(worldName);
    const previous = this.ctx.storage.kv.get<DependencyBaseline>(
      DEPENDENCY_BASELINE_KEY,
    );
    const startedAt = Date.now();
    const skipped = (reason: string, fields: Record<string, unknown> = {}) =>
      console.log(
        JSON.stringify({
          level: "info",
          event: "sandbox_dependencies_backup_skipped",
          reason,
          ...fields,
          probeMs: Date.now() - startedAt,
        }),
      );
    try {
      const result = await this.#run(
        [
          "bash",
          "-c",
          DEPENDENCY_PROBE_SCRIPT,
          "probe",
          String(previous?.mark ?? 0),
          previous?.fingerprint ?? "",
        ],
        { cwd: DEPENDENCY_BACKUP_DIR },
      );
      const probe = parseDependencyProbe(result.stdout);
      if (!probe) {
        throw new Error(
          result.stderr.trim().slice(-500) || "the probe printed no result",
        );
      }
      if (probe.state !== "changed") return skipped(probe.state);
      if (probe.bytes > DEPENDENCY_BACKUP_MAX_BYTES) {
        return skipped("over_cap", {
          sourceBytes: probe.bytes,
          capBytes: DEPENDENCY_BACKUP_MAX_BYTES,
        });
      }
      const foreign = probe.foreign.map(dependencyExcludeForPath);
      if (
        probe.foreign.length > DEPENDENCY_FOREIGN_LIMIT ||
        foreign.some((pattern) => pattern === null)
      ) {
        return skipped("foreign_files", { foreignCount: probe.foreign.length });
      }
      const archiveStartedAt = Date.now();
      const backups = this.#dependencyBackups(worldName);
      const record = await backups.backup({
        dir: DEPENDENCY_BACKUP_DIR,
        name: "stella-dependencies",
        exclude: [...DEPENDENCY_BACKUP_EXCLUDES, ...(foreign as string[])],
        signal: AbortSignal.timeout(DEPENDENCY_TRANSFER_TIMEOUT_MS),
      });
      const next: StoredDependencyBackup = {
        record,
        fingerprint: probe.fingerprint,
        mark: probe.now,
        bytes: probe.bytes,
        takenAt: Date.now(),
      };
      const replaced = await world.replaceDependencyBackup(
        next,
        diskClass(size),
        this.ctx.id.toString(),
      );
      this.ctx.storage.kv.put(DEPENDENCY_BASELINE_KEY, {
        mark: next.mark,
        fingerprint: next.fingerprint,
      } satisfies DependencyBaseline);
      if (replaced && replaced.record.id !== record.id) {
        await backups.delete(replaced.record).catch(() => undefined);
      }
      console.log(
        JSON.stringify({
          level: "info",
          event: "sandbox_dependencies_backed_up",
          sizeBytes: record.size,
          sourceBytes: probe.bytes,
          excludedForeign: probe.foreign.length,
          probeMs: archiveStartedAt - startedAt,
          backupMs: Date.now() - archiveStartedAt,
        }),
      );
    } catch (error) {
      console.log(
        JSON.stringify({
          level: "error",
          event: "sandbox_dependencies_backup_failed",
          backupMs: Date.now() - startedAt,
          message: errorText(error),
        }),
      );
    }
  }

  async ensureSession(
    boot: SandboxBoot,
    config: SandboxSessionConfig,
    normalize?: SandboxNormalizeWorkspace,
  ): Promise<SandboxSessionHints> {
    let hints: SandboxSessionHints = {
      worldMaterialized: false,
      skillsDigest: null,
      keeperThreadId: null,
    };
    await this.#active(async () => {
      await this.#recycleSupersededCode();
      await this.#ensure(boot);
      if (normalize && !this.#normalizedRoots.has(normalize.root)) {
        const result = await this.#run(["bash", "-c", normalize.command], {
          cwd: DEFAULT_CWD,
        });
        if (!result.success) {
          throw new Error(
            `Cloud workspace mount boundary validation failed: ${result.stderr.slice(-800)}`,
          );
        }
        this.#normalizedRoots.add(normalize.root);
        this.#saveRuntimeHints();
      }
      hints = {
        worldMaterialized: Boolean(boot.world && this.#materializedWorld === boot.world),
        skillsDigest: this.#materializedSkillsDigest,
        keeperThreadId: this.#keeperThreadId,
      };
    });
    await this.putSession(config);
    return hints;
  }

  async markWorldMaterialized(world: string): Promise<void> {
    if (this.ctx.container?.running && this.#materializedWorld !== world) {
      this.#materializedWorld = world;
      this.#saveRuntimeHints();
    }
  }

  async markSkillsMaterialized(digest: string): Promise<void> {
    if (this.ctx.container?.running && this.#materializedSkillsDigest !== digest) {
      this.#materializedSkillsDigest = digest;
      this.#saveRuntimeHints();
    }
  }

  async markClaudeKeeperWarmed(threadId: string): Promise<void> {
    if (this.ctx.container?.running && this.#keeperThreadId !== threadId) {
      this.#keeperThreadId = threadId;
      this.#saveRuntimeHints();
    }
  }

  async fetchPort(
    boot: SandboxBoot,
    request: SandboxPortFetchRequest,
  ): Promise<SandboxPortFetchResponse> {
    return await this.#active(async () => {
      // A daemon port belongs to one process, not to the reusable sandbox name.
      // Only this pre-fetch fence can certify that no bytes were dispatched.
      const missing = () => request.processId !== undefined && (
        !this.#container.running || this.#startedProcesses?.has(request.processId) === false
      );
      const stale = { ok: false, status: 410, text: "", notDispatched: true } as const;
      if (missing()) {
        this.#throwIfBudgetStopped();
        return stale;
      }
      await this.#ensure(boot);
      if (missing()) return stale;
      if (!request.saving && request.path === "/rpc") this.#throwIfBudgetStopped();
      const path = request.path.startsWith("/") ? request.path : `/${request.path}`;
      const response = await this.#container.getTcpPort(request.port).fetch(
        `http://127.0.0.1:${request.port}${path}`,
        {
          method: request.method ?? "GET",
          ...(request.headers ? { headers: request.headers } : {}),
          ...(request.body !== undefined ? { body: request.body } : {}),
          ...(request.timeoutMs !== undefined
            ? { signal: AbortSignal.timeout(request.timeoutMs) }
            : {}),
        },
      );
      if (request.stream && response.ok && response.body) {
        return { ok: true, status: response.status, text: "", body: response.body };
      }
      return {
        ok: response.ok,
        status: response.status,
        // During rolling deploys older callers still receive the entire tool result as text.
        text: request.stream
          ? new TextDecoder().decode(await readBoundedResponseBytes(response, 64 * 1024))
          : await response.text(),
      };
    });
  }

  async prepareFiles(
    boot: SandboxBoot,
    request: SandboxPrepareFilesRequest,
  ): Promise<{ success: true }> {
    return await this.#active(async () => {
      await this.#ensure(boot);
      if (request.clearKeeperThread && this.#keeperThreadId !== null) {
        this.#keeperThreadId = null;
        this.#saveRuntimeHints();
      }
      const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
      const preCommands: string[] = [];
      const createdDirs = new Set<string>();
      for (const target of request.removePaths ?? []) {
        preCommands.push(`rm -rf -- ${quote(target)}`);
      }
      for (const dir of request.dirs ?? []) {
        preCommands.push(`mkdir -p -- ${quote(dir.path)}`);
        createdDirs.add(dir.path);
        if (dir.owner) preCommands.push(`chown ${quote(dir.owner)} -- ${quote(dir.path)}`);
        if (dir.mode) preCommands.push(`chmod ${quote(dir.mode)} -- ${quote(dir.path)}`);
      }
      const files = request.files ?? [];
      if (files.length > 0) {
        let approxChars = preCommands.reduce((sum, line) => sum + line.length + 1, 0);
        for (const file of files) {
          approxChars += Math.ceil(file.content.length * 1.45) + file.path.length * 4 + 128;
        }
        if (approxChars <= PREPARE_FILES_INLINE_MAX_CHARS) {
          const inlineLines = [...preCommands];
          for (const file of files) {
            const parent = file.path.slice(0, file.path.lastIndexOf("/")) || "/";
            if (parent !== "/" && !createdDirs.has(parent)) {
              inlineLines.push(`mkdir -p -- ${quote(parent)}`);
              createdDirs.add(parent);
            }
            const b64 = utf8ToBase64(file.content);
            if (file.onlyIfChanged) {
              const tmp = quote(`${file.path}.stella-tmp.$$`);
              inlineLines.push(
                `(umask 077 && printf '%s' '${b64}' | base64 -d > ${tmp})`,
                `if [ -f ${quote(file.path)} ] && cmp -s -- ${tmp} ${quote(file.path)}; then rm -f -- ${tmp}; else ${file.mode ? `chmod ${quote(file.mode)} -- ${tmp} && ` : ""}mv -f -- ${tmp} ${quote(file.path)}; fi`,
              );
            } else if (file.mode) {
              inlineLines.push(
                `(umask 077 && printf '%s' '${b64}' | base64 -d > ${quote(file.path)})`,
                `chmod ${quote(file.mode)} -- ${quote(file.path)}`,
              );
            } else {
              inlineLines.push(
                `printf '%s' '${b64}' | base64 -d > ${quote(file.path)}`,
              );
            }
          }
          const inlineScript = inlineLines.join("\n");
          if (inlineScript.length <= PREPARE_FILES_INLINE_MAX_CHARS) {
            const single = await this.#run(["sh", "-ec", inlineScript]);
            if (!single.success) {
              throw new Error(
                `Sandbox prepareFiles failed: ${single.stderr.trim().slice(-300)}`,
              );
            }
            return { success: true };
          }
        }
      }
      if (preCommands.length > 0) {
        const pre = await this.#run(["sh", "-ec", preCommands.join(" && ")]);
        if (!pre.success) {
          throw new Error(
            `Sandbox prepareFiles directory setup failed: ${pre.stderr.trim().slice(-300)}`,
          );
        }
      }
      if (files.length > 0) {
        const writtenFlags = await Promise.all(
          files.map(async (file): Promise<boolean> => {
            if (file.onlyIfChanged) {
              try {
                const existing = await (await this.#fs.readFile(file.path)).text();
                if (existing === file.content) return false;
              } catch (error) {
                if (!SandboxFileError.is(error) || error.code !== "ENOENT") throw error;
              }
            }
            try {
              await this.#fs.writeFile(file.path, file.content);
            } catch (error) {
              if (!SandboxFileError.is(error) || error.code !== "ENOENT") throw error;
              const parent = file.path.slice(0, file.path.lastIndexOf("/")) || "/";
              await this.#fs.mkdir(parent, { recursive: true });
              await this.#fs.writeFile(file.path, file.content);
            }
            return true;
          }),
        );
        const modeCommands = files
          .filter((file, index) => Boolean(file.mode) && (writtenFlags[index] || !file.onlyIfChanged))
          .map((file) => `chmod ${quote(file.mode!)} -- ${quote(file.path)}`);
        if (modeCommands.length > 0) {
          const post = await this.#run(["sh", "-ec", modeCommands.join(" && ")]);
          if (!post.success) {
            throw new Error(
              `Sandbox prepareFiles chmod failed: ${post.stderr.trim().slice(-300)}`,
            );
          }
        }
      }
      return { success: true };
    });
  }

  async putSession(config: SandboxSessionConfig): Promise<void> {
    do {
      await this.#stopping.drained();
      await this.#agentStop.drained();
    } while (this.#stopping.current || this.#agentStop.current);
    const kv = this.ctx.storage.kv;
    if (this.ctx.container?.running) this.#throwIfBudgetStopped();
    const generation = (kv.get<number>(SESSION_GENERATION_KEY) ?? 0) + 1;
    kv.put(SESSION_GENERATION_KEY, generation);
    kv.put(`${SESSION_PREFIX}${config.id}`, { ...config, generation });
    if (kv.get<boolean>(STOP_PENDING_KEY)) this.#clearPendingStop();
    if (this.ctx.container?.running && kv.get<StoredUnsavedSnapshot>(UNSAVED_SNAPSHOT_KEY)) {
      const stale = kv.get<StoredUnsavedSnapshot>(UNSAVED_SNAPSHOT_KEY)!;
      kv.delete(UNSAVED_SNAPSHOT_KEY);
      if (!kv.get<StoredUnsavedHold>(UNSAVED_HOLD_KEY)) {
        const now = Date.now();
        kv.put(UNSAVED_HOLD_KEY, {
          ...stale.hold,
          until: now + UNSAVED_HOLD_MAX_MS,
          checkAt: now + UNSAVED_RETRY_MS[0],
          attempts: 0,
          snapshotAttempts: 0,
          generation: generation - 1,
        } satisfies StoredUnsavedHold);
        await this.#armAlarm();
      }
      this.#logUnsaved("info", "unsaved_snapshot_superseded", stale.hold, { snapshotId: stale.id });
    }
    const hold = kv.get<StoredBackgroundHold>(BACKGROUND_HOLD_KEY);
    if (hold) await this.#endBackgroundHold(hold);
  }

  async getSession(id: string): Promise<SandboxSessionConfig | null> {
    return this.ctx.storage.kv.get<SandboxSessionConfig>(
      `${SESSION_PREFIX}${id}`,
    ) ?? null;
  }

  // Recovery drops a stopped turn's session before it has saved the workspace. That record is what keeps the container
  // from being recycled, so the turn's release drops it, once the workspace is saved or held.
  async deleteSession(id: string): Promise<void> {
    const key = `${SESSION_PREFIX}${id}`;
    if (this.ctx.container?.running && this.ctx.storage.kv.get<SandboxSessionConfig>(key)?.saveTarget) return;
    this.ctx.storage.kv.delete(key);
  }

  async exec(
    boot: SandboxBoot,
    request: SandboxExecRequest,
  ): Promise<SandboxExecResult> {
    return await this.#active(async () => {
      await this.#ensure(boot);
      if (!request.saving) this.#throwIfBudgetStopped();
      return await this.#run(
        [...timeoutArgv(request.timeoutMs), "bash", "-c", request.command],
        { cwd: request.cwd ?? DEFAULT_CWD, env: cleanEnv(request.env) },
      );
    });
  }

  async stopDaemonIfRunning(request: SandboxStopDaemonRequest): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    if (
      !this.ctx.container?.running ||
      kv.get<boolean>(BOOT_INCOMPLETE_KEY) ||
      kv.get<string>(SPARE_KEY) !== undefined ||
      kv.get<string>(ADOPTING_KEY) !== undefined
    ) {
      return false;
    }
    return await this.#active(async () => {
      if (!this.ctx.container?.running) return false;
      const processDir =
        request.daemonProcessId && /^[A-Za-z0-9._-]{1,128}$/u.test(request.daemonProcessId)
          ? processDirectory(request.daemonProcessId)
          : "";
      try {
        const result = await this.#run(
          [
            ...timeoutArgv(request.timeoutMs ?? 10_000),
            "bash",
            "-c",
            STOP_DAEMON_SCRIPT,
            "stop-daemon",
            request.daemonPidPath,
            request.daemonDirectory,
            processDir,
          ],
          { cwd: DEFAULT_CWD },
        );
        return result.success;
      } catch {
        return false;
      }
    });
  }

  async readFile(
    boot: SandboxBoot,
    path: string,
    encoding: "base64" | "utf-8" | "none" = "utf-8",
  ): Promise<
    | { success: true; encoding: "base64" | "utf-8"; content: string; size: number }
    | { success: true; encoding: "none"; content: ReadableStream; size: number }
  > {
    return await this.#active(async () => {
      await this.#ensure(boot);
      if (encoding === "none") {
        const [statResult, fileResult] = await Promise.allSettled([
          this.#fs.stat(path),
          this.#fs.readFile(path),
        ]);
        if (statResult.status === "rejected") {
          if (fileResult.status === "fulfilled") {
            await fileResult.value.body?.cancel().catch(() => undefined);
          }
          throw statResult.reason;
        }
        if (fileResult.status === "rejected") throw fileResult.reason;
        return {
          success: true,
          encoding,
          content: fileResult.value.body!,
          size: Number(statResult.value.size),
        };
      }
      const response = await this.#fs.readFile(path);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        success: true,
        encoding,
        content: encoding === "base64" ? bytesToBase64(bytes) : decoder.decode(bytes),
        size: bytes.byteLength,
      };
    });
  }

  async writeFile(
    boot: SandboxBoot,
    path: string,
    content: string | ReadableStream<Uint8Array>,
    encoding: "base64" | "utf-8" = "utf-8",
  ): Promise<{ success: true }> {
    return await this.#active(async () => {
      await this.#ensure(boot);
      const bytes =
        typeof content === "string" && encoding === "base64"
          ? base64ToBytes(content)
          : content;
      const parent = path.slice(0, path.lastIndexOf("/")) || "/";
      if (typeof bytes !== "string" && !(bytes instanceof Uint8Array)) {
        await this.#fs.mkdir(parent, { recursive: true });
      }
      try {
        await this.#fs.writeFile(path, bytes);
      } catch (error) {
        if (!SandboxFileError.is(error) || error.code !== "ENOENT") throw error;
        await this.#fs.mkdir(parent, { recursive: true });
        await this.#fs.writeFile(path, bytes);
      }
      return { success: true };
    });
  }

  async deleteFile(boot: SandboxBoot, path: string): Promise<{ success: true }> {
    return await this.#active(async () => {
      await this.#ensure(boot);
      await this.#fs.remove(path);
      return { success: true };
    });
  }

  async mkdir(
    boot: SandboxBoot,
    path: string,
    recursive: boolean,
  ): Promise<{ success: true }> {
    return await this.#active(async () => {
      await this.#ensure(boot);
      await this.#fs.mkdir(path, { recursive });
      return { success: true };
    });
  }

  async exists(boot: SandboxBoot, path: string): Promise<boolean> {
    return await this.#active(async () => {
      await this.#ensure(boot);
      try {
        await this.#fs.lstat(path);
        return true;
      } catch (error) {
        if (SandboxFileError.is(error) && error.code === "ENOENT") return false;
        throw error;
      }
    });
  }

  async startProcess(
    boot: SandboxBoot,
    request: SandboxExecRequest & { processId: string },
  ): Promise<SandboxProcessInfo> {
    return await this.#active(async () => {
      await this.#ensure(boot);
      this.#throwIfBudgetStopped();
      const dir = processDirectory(request.processId);
      if (this.#startingProcesses.has(request.processId)) {
        throw new Error(`Sandbox process ${request.processId} is already running.`);
      }
      this.#startingProcesses.add(request.processId);
      try {
        const isKnownFresh =
          this.#startedProcesses !== null && !this.#startedProcesses.has(request.processId);
        if (!isKnownFresh) {
          const prep = await this.#run([
            "sh",
            "-c",
            PREPARE_PROCESS_SCRIPT,
            "prepare-process",
            dir,
          ]);
          if (prep.stdout.trim() === "running") {
            throw new Error(`Sandbox process ${request.processId} is already running.`);
          }
          if (!prep.success) {
            throw new Error(
              `Sandbox process ${request.processId} directory setup failed: ${prep.stderr.trim().slice(-300)}`,
            );
          }
        }
        if (this.#startedProcesses !== null && !this.#startedProcesses.has(request.processId)) {
          if (this.#startedProcesses.size >= STARTED_PROCESSES_MAX) {
            this.#startedProcesses = null;
          } else {
            this.#startedProcesses.add(request.processId);
          }
          this.#saveRuntimeHints();
        }
        this.#justStartedProcesses.set(request.processId, Date.now());
        await this.#container.exec(
          [
            "bash",
            "-c",
            RUN_SCRIPT,
            "run",
            dir,
            ...timeoutArgv(request.timeoutMs),
            "bash",
            "-c",
            request.command,
          ],
          {
            cwd: request.cwd ?? DEFAULT_CWD,
            env: cleanEnv(BASE_ENV, request.env),
            stdout: "ignore",
            stderr: "ignore",
          },
        );
        return { id: request.processId, status: "running" };
      } finally {
        this.#startingProcesses.delete(request.processId);
      }
    });
  }

  async getProcess(id: string): Promise<SandboxProcessInfo | null> {
    return await this.#active(async () => {
      if (!this.ctx.container?.running) {
        this.#throwIfBudgetStopped();
        return { id, status: "killed", exitCode: 137 };
      }
      const result = await this.#run([
        "bash",
        "-c",
        STATUS_SCRIPT,
        "status",
        processDirectory(id),
      ]);
      const status = statusFromLine(id, result.stdout);
      if (status === null) {
        const startedAt = this.#justStartedProcesses.get(id);
        if (startedAt !== undefined && Date.now() - startedAt < JUST_STARTED_PROCESS_GRACE_MS) {
          return { id, status: "starting" };
        }
        this.#justStartedProcesses.delete(id);
      } else {
        this.#justStartedProcesses.delete(id);
      }
      return status;
    });
  }

  async processLogs(id: string): Promise<{ stdout: string; stderr: string }> {
    return await this.#active(async () => {
      if (!this.ctx.container?.running) return { stdout: "", stderr: "" };
      const dir = processDirectory(id);
      const read = async (name: string) => {
        try {
          return await (await this.#fs.readFile(`${dir}/${name}`)).text();
        } catch (error) {
          if (SandboxFileError.is(error) && error.code === "ENOENT") return "";
          throw error;
        }
      };
      const [stdout, stderr] = await Promise.all([
        read("stdout.log"),
        read("stderr.log"),
      ]);
      return { stdout, stderr };
    });
  }

  async waitForExit(
    id: string,
    timeoutMs: number,
  ): Promise<{ exitCode: number }> {
    return await this.#active(async () => {
      if (!this.ctx.container?.running) {
        this.#throwIfBudgetStopped();
        throw new Error(`Sandbox process ${id} is not running.`);
      }
      const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
      const process = await this.#container.exec(
        ["bash", "-c", WAIT_FOR_EXIT_SCRIPT, "wait", processDirectory(id)],
        { signal, env: { ...BASE_ENV } },
      );
      const output = await process.output();
      if (!this.ctx.container?.running) this.#throwIfBudgetStopped();
      if (signal.aborted) {
        throw new Error(`Sandbox process ${id} did not exit in time.`);
      }
      const value = decoder.decode(output.stdout).trim();
      if (value === "lost") return { exitCode: 137 };
      const exitCode = Number(value);
      if (!Number.isSafeInteger(exitCode)) {
        throw new Error(`Sandbox process ${id} reported no exit code.`);
      }
      return { exitCode };
    });
  }

  async killProcess(id: string, signal = "SIGTERM"): Promise<boolean> {
    return await this.#active(async () => {
      if (!this.ctx.container?.running) return false;
      const name = SIGNALS[signal] ?? signal.replace(/^SIG/u, "");
      const result = await this.#run([
        "bash",
        "-c",
        KILL_SCRIPT,
        "kill",
        processDirectory(id),
        name,
      ]);
      return result.exitCode === 0;
    });
  }
}
