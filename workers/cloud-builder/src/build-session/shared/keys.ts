import { Effect } from "effect";
import { runToolEffect } from "@stella/runtime/kernel/tools/effect-runtime.js";
import type { ExecutionSession } from "../../sandbox-client.js";
import {
  TURN_OWNER_GENERATION_HEADER,
  type CloudTurnSource,
} from "@stella/contracts/turn-plane/turn-start";
import { HEADER_OWNER } from "../../conversation-types.js";
import type { TurnEventEvent } from "@stella/contracts/turn-plane/owner-events";
import { sha256Hex } from "../../hash.js";
import { builderServiceSecret, builderServiceSecrets } from "../../secret-rotation.js";
import { APP_BUILD_ROOT, IN_TOOL_TREE, WORLD_ROOT } from "../../workspace.js";
import type { OwnerGateRefusalCode } from "../../owner-gate.js";
import { AgentTurnAuthorityLostError } from "./errors.js";
import type { Env } from "./env.js";
import type { TurnRequest } from "./types.js";

export const OWNER_EVENT_DEBT_KEY = "ownerEventDebt";

export const AGENT_CONTAINER_LARGE_KEY = "agentContainerLarge";

export const AGENT_CONTAINER_SIZE_KEY = "agentContainerSize";

/** The container a thread adopted as its owner's spare; every later turn of the thread runs there too. */
export const AGENT_THREAD_SANDBOX_KEY = "agentThreadSandbox";

/** The sandbox a thread last moved to because its own had no whole-Drive view: it never moves again from there. */
export const AGENT_DRIVE_MOVE_KEY = "agentDriveViewMovedTo";

/** Exact identity of the last durably accepted turn, kept across terminal cleanup for dispatch reconciliation. */
export const LAST_ACCEPTED_TURN_KEY = "lastAcceptedTurn";

export type LastAcceptedTurn = {
  ownerId: string;
  ownerGeneration: string;
  turnId: string;
  attemptGeneration: number;
};

export const CONTAINER_OOM_BASELINE_KEY = "containerOomBaseline";

export const BUILD_SESSION_CONTAINER_SIZE_KEYS = {
  size: AGENT_CONTAINER_SIZE_KEY,
  oomBaseline: CONTAINER_OOM_BASELINE_KEY,
  legacyLarge: AGENT_CONTAINER_LARGE_KEY,
} as const;

export const OWNER_EVENT_DEBT_MAX = 200;

export const OWNER_EVENT_DEBT_RETRY_MS = 30_000;

export const CLOUD_TURN_SOURCES: readonly CloudTurnSource[] = [
  "desktop",
  "web",
  "mobile",
  "schedule",
  "agent-thread",
  "placement",
  "probe",
  "slack",
];

export const OWNER_GATE_REFUSAL_STATUS: Record<OwnerGateRefusalCode, number> = {
  owner_purged: 410,
  sign_in_required: 403,
  subscription_required: 403,
  owner_suspended: 403,
  generation_stale: 409,
  internal: 503,
};

export const TERMINAL_EVENT_STATUS: Record<
  string,
  NonNullable<TurnEventEvent["terminalStatus"]>
> = {
  completed: "completed",
  failed: "failed",
  canceled: "canceled",
  waiting_for_user: "waiting_for_user",
};

export type TurnDispatchIdentity = Pick<
  TurnRequest,
  | "kind"
  | "ownerId"
  | "appId"
  | "turnId"
  | "prompt"
  | "description"
  | "source"
  | "clientMsgId"
  | "parentTurnId"
  | "parentThreadId"
  | "agentDepth"
  | "agentRole"
  | "orchestratorCliDigest"
  | "originDeviceId"
  | "originConversationId"
  | "workspace"
  | "preflightDelayMs"
  | "watchdogMs"
  | "conversationId"
  | "sessionId"
  | "threadId"
  | "execution"
  | "ownerGeneration"
  | "attemptGeneration"
  | "turnBrokerRoute"
>;

export const turnDispatchIdentity = (
  turn: TurnRequest,
): TurnDispatchIdentity => ({
  kind: turn.kind,
  ownerId: turn.ownerId,
  appId: turn.appId,
  turnId: turn.turnId,
  prompt: turn.prompt,
  description: turn.description,
  source: turn.source,
  clientMsgId: turn.clientMsgId,
  parentTurnId: turn.parentTurnId,
  parentThreadId: turn.parentThreadId,
  agentDepth: turn.agentDepth,
  agentRole: turn.agentRole,
  orchestratorCliDigest: turn.orchestratorCliDigest,
  originDeviceId: turn.originDeviceId,
  originConversationId: turn.originConversationId,
  workspace: turn.workspace,
  preflightDelayMs: turn.preflightDelayMs,
  watchdogMs: turn.watchdogMs,
  conversationId: turn.conversationId,
  sessionId: turn.sessionId,
  threadId: turn.threadId,
  execution: turn.execution,
  ownerGeneration: turn.ownerGeneration,
  attemptGeneration: turn.attemptGeneration,
  turnBrokerRoute: turn.turnBrokerRoute,
});

export type StoredTurn = Omit<TurnRequest, "orchestratorCli" | "preclaimed">;

export const durableTurnRecord = (turn: TurnRequest): StoredTurn => {
  const { orchestratorCli: _spec, preclaimed: _preclaimed, ...record } = turn;
  return record;
};

export const callOrchestratorCliTurnRoute = async (
  env: Pick<Env, "ORCHESTRATOR_SESSIONS">,
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "conversationId">,
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> => {
  const conversationId = turn.conversationId?.trim() ?? "";
  if (!conversationId) throw new AgentTurnAuthorityLostError();
  return await env.ORCHESTRATOR_SESSIONS.getByName(conversationId).fetch(
    `${ORCHESTRATOR_INTERNAL_ORIGIN}${path}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HEADER_OWNER]: turn.ownerId,
        [HEADER_CONVERSATION_ID]: conversationId,
        [TURN_OWNER_GENERATION_HEADER]: turn.ownerGeneration,
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    },
  );
};

export const exactTurnIdentityMatches = (
  current: TurnRequest | undefined,
  expected: TurnRequest,
): boolean =>
  current !== undefined &&
  current.ownerId === expected.ownerId &&
  current.ownerGeneration === expected.ownerGeneration &&
  current.turnId === expected.turnId &&
  current.kind === expected.kind &&
  current.appId === expected.appId &&
  current.conversationId === expected.conversationId &&
  current.sessionId === expected.sessionId &&
  current.threadId === expected.threadId &&
  current.attemptGeneration === expected.attemptGeneration;

export const BUILD_OWNER_FENCE_LEASE_RECEIPT_PREFIX =
  "buildOwnerFenceLeaseReceipt:";

export const BUILD_OWNER_FENCE_LEASE_SLOT_PREFIX = "ownerFenceLeaseSlot:";

export const OWNER_FENCE_LEASE_RETRY_MS = 30_000;

export const buildOwnerFenceLeaseReceiptKey = (leaseId: string): string =>
  `${BUILD_OWNER_FENCE_LEASE_RECEIPT_PREFIX}${leaseId}`;

export const isBuildOwnerFenceDurabilityKey = (key: string): boolean =>
  key.startsWith(BUILD_OWNER_FENCE_LEASE_RECEIPT_PREFIX) ||
  key.startsWith(BUILD_OWNER_FENCE_LEASE_SLOT_PREFIX);

export const json = (body: unknown, status = 200): Response =>
  Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const withInfrastructureDeadline = async <T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> => {
  return await runToolEffect(
    Effect.raceFirst(
      Effect.tryPromise({
        try: () => operation,
        catch: (error) => error,
      }),
      Effect.sleep(timeoutMs).pipe(
        Effect.flatMap(() => Effect.fail(new Error(message))),
      ),
    ),
  );
};

export const log = (
  level: "info" | "error",
  event: string,
  fields: Record<string, unknown> = {},
) => {
  console[level](
    JSON.stringify({
      service: "stella-v2-cloud-builder",
      event,
      timestamp: new Date().toISOString(),
      ...fields,
    }),
  );
};

export const sessionName = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);

export const OWNER_PURGE_STALE_LEASE_GRACE_MS = 35_000;

export const backupDebtKey = (workspaceKey: string): string =>
  `${workspaceKey}:backup-debt`;

export const turnStateCheckpointOperationKey = (requestId: string): string =>
  `turnStateCheckpointOperation:${requestId}`;

export const builderFallbackTranscriptKey = (
  turnId: string,
  attemptGeneration: number,
): string => `builderFallbackTranscript:${turnId}:${attemptGeneration}`;

export const agentExecutionMarkerKey = (
  turnId: string,
  attemptGeneration: number,
): string => `agentExecutionMarker:${turnId}:${attemptGeneration}`;

export const nativeTransientBackupKey = (turnId: string): string =>
  `nativeTransientBackup:${turnId}`;

export const nativeBackupDebtKey = (workspaceKey: string): string =>
  `${workspaceKey}:native-backup-debt`;

const nativeStateIntegrityKeyWith = async (
  secret: string,
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "threadId">,
): Promise<string> =>
  await sha256Hex(
    [
      "stella-native-state-v2",
      secret,
      turn.ownerId,
      turn.ownerGeneration,
      turn.threadId,
    ].join("\u0000"),
  );

export const nativeStateIntegrityKeyFor = async (
  env: Pick<Env, "BUILDER_SERVICE_SECRET">,
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "threadId">,
): Promise<string> =>
  await nativeStateIntegrityKeyWith(builderServiceSecret(env), turn);

export const nativeStateIntegrityKeysFor = async (
  env: Pick<Env, "BUILDER_SERVICE_SECRET">,
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "threadId">,
): Promise<string[]> =>
  await Promise.all(
    builderServiceSecrets(env).map((secret) =>
      nativeStateIntegrityKeyWith(secret, turn),
    ),
  );

export const nativeStateThreadHash = async (
  turn: Pick<TurnRequest, "threadId">,
): Promise<string> => {
  if (!turn.threadId) throw new AgentTurnAuthorityLostError();
  return await sha256Hex(turn.threadId);
};

export const AGENT_WATCHDOG_DEADLINE_KEY = "agentWatchdogDeadlineAt";

export const BUILDER_FALLBACK_MAX_RETRIES = 10;

export const builderFallbackRetryKey = (
  turnId: string,
  attemptGeneration: number,
): string => `builderFallbackRetries:${turnId}:${attemptGeneration}`;

export const AGENT_TURN_HEARTBEAT_MS = 15_000;

/**
 * A cloud agent turn has no fixed length; it ends when it stops making progress
 * (model output or tool activity reaching its broker). Its longest legitimate
 * silence is one Claude Code MCP tool call, which may stay idle for
 * CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT_MS (30 minutes).
 */
export const AGENT_LIVENESS_WINDOW_MS = 35 * 60_000;

export const agentLivenessWindowMs = (turn: Pick<TurnRequest, "watchdogMs">): number =>
  Math.max(1_000, turn.watchdogMs ?? AGENT_LIVENESS_WINDOW_MS);

/** Set when the liveness watchdog stops a turn, to tell the user why. */
export const AGENT_STALLED_KEY = "agentStalled";

export const AGENT_RECOVERY_PENDING_KEY = "agentRecoveryPending";

export const agentRecoveryIdentity = (turn: TurnRequest): string =>
  `${turn.turnId}:${turn.attemptGeneration ?? 0}`;


export const ORCHESTRATOR_INTERNAL_ORIGIN = "https://orchestrator-session";
export const HEADER_CONVERSATION_ID = "x-stella-conversation-id";
export const HEADER_BUILD_SESSION_NAME = "x-stella-build-session-name";
export const HEADER_TURN_BROKER_ENDPOINT = "x-stella-turn-broker-endpoint";

const FORK_WORKSPACE_ROOT = /^\/workspace\/forks\/fork-[0-9a-f-]{36}\/world$/u;

export const normalizeToolWorkspaceRootLines = (workspaceRoot: string): string[] => {
  if (
    workspaceRoot !== WORLD_ROOT &&
    workspaceRoot !== APP_BUILD_ROOT &&
    !FORK_WORKSPACE_ROOT.test(workspaceRoot)
  ) {
    throw new Error("Invalid cloud workspace mount path.");
  }
  return [
    "test ! -L /workspace",
    'test "$(readlink -f /workspace)" = /workspace',
    "test \"$(stat -c '%u:%g:%a' /workspace)\" = 0:42424:750",
    `if [ -e '${workspaceRoot}' ] || [ -L '${workspaceRoot}' ]; then test -d '${workspaceRoot}' && test ! -L '${workspaceRoot}'; else mkdir -p '${workspaceRoot}'; fi`,
    `chown 42424:42424 '${workspaceRoot}'`,
    `chmod 0750 '${workspaceRoot}'`,
    `test "$(readlink -f '${workspaceRoot}')" = '${workspaceRoot}'`,
    `test "$(stat -c '%u:%g:%a' '${workspaceRoot}')" = 42424:42424:750`,
    ...(workspaceRoot !== APP_BUILD_ROOT
      ? [
          `if [ -e '${workspaceRoot}/drive' ] || [ -L '${workspaceRoot}/drive' ]; then test -d '${workspaceRoot}/drive' && test ! -L '${workspaceRoot}/drive'; else ${IN_TOOL_TREE} mkdir -m 0750 '${workspaceRoot}/drive'; fi`,
          `chown -h 42424:42424 '${workspaceRoot}/drive'`,
          `${IN_TOOL_TREE} chmod 0750 '${workspaceRoot}/drive'`,
          `test "$(readlink -f '${workspaceRoot}/drive')" = '${workspaceRoot}/drive'`,
          `test "$(stat -c '%u:%g:%a' '${workspaceRoot}/drive')" = 42424:42424:750`,
        ]
      : []),
    "if [ -e /workspace/.stella-tool-home ] || [ -L /workspace/.stella-tool-home ]; then test -d /workspace/.stella-tool-home && test ! -L /workspace/.stella-tool-home && test \"$(stat -c '%u:%g:%a' /workspace/.stella-tool-home)\" = 42424:42424:700; else mkdir /workspace/.stella-tool-home && chown 42424:42424 /workspace/.stella-tool-home && chmod 0700 /workspace/.stella-tool-home; fi",
    "test ! -L /home/stella-native-state",
    'test "$(readlink -f /home/stella-native-state)" = /home/stella-native-state',
    "test \"$(stat -c '%u:%g:%a' /home/stella-native-state)\" = 0:0:700",
    "test ! -L /home/stella-host-state",
    'test "$(readlink -f /home/stella-host-state)" = /home/stella-host-state',
    "test \"$(stat -c '%u:%g:%a' /home/stella-host-state)\" = 0:0:700",
  ];
};

export const normalizeToolWorkspaceRoot = async (
  session: Pick<ExecutionSession, "exec">,
  workspaceRoot: string,
): Promise<void> => {
  const command = ["set -eux", ...normalizeToolWorkspaceRootLines(workspaceRoot)].join("; ");
  const result = await session.exec(command);
  if (!result.success) {
    log("error", "cloud_workspace_boundary_failed", {
      exitCode: result.exitCode,
      trace: result.stderr.slice(-800),
    });
    throw new Error("Cloud workspace mount boundary validation failed.");
  }
};

export const R2_SWEEP_MAX_PAGES = 10_000;

export const BACKUP_ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const sweepR2Prefix = async (
  bucket: R2Bucket,
  prefix: string,
): Promise<{ deleted: number; done: boolean }> => {
  let deleted = 0;
  let cursor: string | undefined;
  for (let page = 0; page < R2_SWEEP_MAX_PAGES; page += 1) {
    const listing = await bucket.list({
      prefix,
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    });
    const keys = listing.objects.map((object) => object.key);
    if (keys.length > 0) {
      await bucket.delete(keys);
      deleted += keys.length;
    }
    if (!listing.truncated) return { deleted, done: true };
    cursor = listing.cursor;
  }
  return { deleted, done: false };
};

// Not an env var: every shell the agent spawns inherits the executor's
// environment, and `unsetenv` does not scrub `/proc/<pid>/environ`.
export const turnBrokerCredentialsPath = (directory: string): string =>
  `${directory}/.turn-broker-${crypto.randomUUID()}.json`;
