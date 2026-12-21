import type {
  CallArgs,
  CallName,
  CallResult,
  ViewArgs,
  ViewName,
  ViewResult,
} from "@stella/contracts/backend/api";
import type { AgentLineage } from "@stella/contracts/agent-depth";
import type { AgentInputSender } from "@stella/contracts/agent-rules";
import type { OwnerSnapshot } from "@stella/contracts/turn-plane/owner-snapshot";
import type { MemoryPolicyChange } from "@stella/contracts/turn-plane/memory-policy";
import type { Migration, OwnerCaller, OwnerDb, OwnerDbReader, OwnerJobs } from "@stella/owner-store/core";
import type { Parser } from "./args.js";

export type {
  Migration,
  OwnerCaller,
  OwnerDb,
  OwnerDbReader,
  OwnerJobs,
  SqlValue,
} from "@stella/owner-store/core";

export type OwnerHost = {
  finishDispatch?(id: string, from?: import("@stella/contracts/turn-plane/placement").DispatchState): Promise<void>;
  runArchive?(work: () => Promise<void>): void;
  snapshot(): Promise<OwnerSnapshot>;
  dispatchAgentTurn(input: AgentTurnDispatch): Promise<void>;
  deviceDestinations(): Promise<import("@stella/contracts/turn-plane/placement").DeviceDestination[]>;
  waitForDeviceSettle?(deviceId: string, maxWaitMs: number): Promise<void>;
  dispatchDeviceAgentTurn(input: DeviceAgentTurnDispatch): Promise<{ dispatchId: string }>;
  steerAgentTurn(input: {
    threadId: string;
    conversationId: string;
    ownerGeneration: string;
    messageId: string;
    text: string;
    expected?: { turnId: string; attemptGeneration: number };
  }): Promise<null | {
    attemptGeneration: number;
    awaitsAdmission: boolean;
  }>;
  steerDeviceAgentTurn(input: {
    dispatchId: string;
    messageId: string;
    text: string;
  }): Promise<{ delivered: boolean; reason?: "not_running" | "unreachable" | "timeout" }>;
  messageLocalAgent(input: LocalAgentMessage): Promise<{
    outcome: import("@stella/contracts/turn-plane/placement").AgentMessageDeviceOutcome | "unreachable" | "timeout";
  }>;
  askDeviceConsent(input: { deviceId: string; requestedAt: number }): void;
  isDeviceOnline(deviceId: string): boolean;
  relayDeviceRequest(input: {
    deviceId: string;
    method: import("@stella/contracts/turn-plane/device-requests").DeviceRequestMethod;
    params: Record<string, unknown>;
  }): Promise<
    | { ok: true; value: unknown }
    | {
        ok: false;
        code: import("@stella/contracts/turn-plane/device-requests").DeviceRequestErrorCode;
        message: string;
        notSent?: true;
      }
  >;
  stopLocalAgent(input: LocalAgentStop): Promise<{
    outcome: import("@stella/contracts/turn-plane/placement").AgentStopDeviceOutcome | "unreachable" | "timeout";
    receipt?: import("@stella/contracts/turn-plane/placement").AgentStopDeviceReceipt;
  }>;
  controlHarnessAgent(input: HarnessAgentControl): Promise<{
    outcome: "steered" | "resumed" | "stopped" | "pending" | "not_running" | "not_found";
  }>;
  cancelDeviceAgentTurn(input: {
    dispatchId: string;
    cancelRequestId: string;
    reason: string;
  }): Promise<void>;
  deliverAgentCompletion(input: AgentCompletionDelivery): Promise<void>;
  agentReportTarget(input: { conversationId: string; ownerGeneration: string }): Promise<AgentReportTarget>;
  settleCloudAgentLog(input: { threadId: string }): Promise<{ pending: number }>;
  cancelAgentTurn(input: {
    threadId: string;
    conversationId: string;
    turnId: string;
    attemptGeneration: number;
    ownerGeneration: string;
    cancelRequestId: string;
  }): Promise<"canceled" | "changed" | "pending">;
  agentAttemptState(input: {
    threadId: string;
    conversationId: string;
    turnId?: string;
    attemptGeneration: number;
    ownerGeneration: string;
    harness: boolean;
    execution: import("@stella/contracts/agent-engine").CloudExecutionSelection | null;
  }): Promise<import("../cloud-agent-dispatch.js").CloudAgentAttemptState>;
  postConversationCard(input: {
    conversationId: string;
    ownerGeneration: string;
    sourceTurnId: string;
    card: unknown;
    onlyFirst?: boolean;
  }): Promise<boolean>;
  resolveSafeguard(input: {
    conversationId: string;
    ownerGeneration: string;
    action: import("@stella/contracts/safeguard-block").SafeguardAction;
    requestId: string;
  }): Promise<{
    card: import("@stella/contracts/safeguard-block").SafeguardCard;
    ranInCloud: boolean;
  }>;
  homeChanged(ownerGeneration: string, revision: number): Promise<void>;
  changeMemoryPolicy(change: MemoryPolicyChange): Promise<void>;
  appendConversationNote(input: {
    conversationId: string;
    ownerGeneration: string;
    noteId: string;
    text: string;
    /** "busy": the chat is mid-reply and took nothing. */
  }): Promise<"taken" | "busy">;
  conversationBackgroundTurns(input: {
    conversationId: string;
    ownerGeneration: string;
    since: number;
    until: number;
    clientMsgIds?: readonly string[];
  }): Promise<{ background: number; posted: number; running: number }>;
  startAgentMessageTurn(input: {
    ownerGeneration: string;
    conversationId: string;
    clientMsgId: string;
    prompt: string;
    execution?: import("@stella/contracts/agent-engine").CloudExecutionSelection;
    /** Ordered as the user's turn, so it keeps its place ahead of a message typed after it. */
    userTurn?: boolean;
  }): Promise<void>;
  startScheduledTurn(input: ScheduledTurnStart): Promise<ScheduledTurnStarted>;
  purgeOwner(mode: OwnerPurgeMode, requestId: string): Promise<{ pending: string[]; progressed?: boolean; retryAt?: number }>;
};

export type LocalAgentMessage = {
  deviceId: string;
  threadId: string;
  ownerGeneration: string;
  messageId: string;
  text: string;
  sender?: AgentInputSender;
  model?: string;
};

export type HarnessAgentControl = {
  conversationId: string;
  ownerGeneration: string;
  threadId: string;
  commandId: string;
  kind: "message" | "stop";
  text?: string;
};

export type LocalAgentStop = {
  deviceId: string;
  threadId: string;
  ownerGeneration: string;
  commandId: string;
};

export type ScheduledTurnStart = {
  ownerGeneration: string;
  conversationId: string;
  clientMsgId: string;
  prompt: string;
  title: string;
  targetDeviceId?: string;
  computerOnly?: { ownDevice: boolean };
  requiredCapabilities?: import("@stella/contracts/turn-plane/placement").ExecutionCapability[];
  execution?: import("@stella/contracts/agent-engine").CloudExecutionSelection;
  agent?: { description: string; ownPlan?: true; topTier?: true; model?: string; cloudModel?: string };
  reservation?: import("@stella/contracts/turn-plane/turn-start").CloudPiAgentReservation;
};

export type ScheduledTurnStarted = {
  dispatchId?: string;
  cloudTurnId?: string;
  agentThreadId?: string;
};

export type AgentTurnDispatch = {
  ownerGeneration: string;
  conversationId: string;
  threadId: string;
  turnId: string;
  attemptGeneration: number;
  clientMsgId: string;
  description: string;
  prompt: string;
  execution: import("@stella/contracts/agent-engine").CloudExecutionSelection;
  originDeviceId?: string;
  originConversationId?: string;
  workspace?: import("@stella/contracts/turn-plane/turn-start").AgentWorkspaceSize;
  lineage: AgentLineage;
  scheduled?: true;
};

export type DeviceAgentTurnDispatch = {
  ownerGeneration: string;
  conversationId: string;
  threadId: string;
  turnId: string;
  description: string;
  prompt: string;
  targetDeviceId: string;
  requestingDeviceId?: string;
  model?: string;
  lineage: AgentLineage;
  attachments?: readonly string[];
  requeue?: number;
  scheduled?: true;
  owesStarter?: true;
};

export type AgentCompletionDelivery = {
  ownerGeneration: string;
  conversationId: string;
  threadId: string;
  attemptGeneration: number;
  description: string;
  status: "completed" | "failed" | "canceled";
  resultJson?: string;
  errorMessage?: string;
  views?: string[];
  threadUpdatedAt: number;
  clientMsgId: string;
};

export type AgentReportTarget =
  | { kind: "cloud" }
  | { kind: "device"; deviceId: string; epoch: number }
  | { kind: "sender" };

export class DispatchError extends Error {
  readonly retryable: boolean;
  readonly code: string | undefined;
  constructor(message: string, retryable: boolean, code?: string) {
    super(message);
    this.name = "DispatchError";
    this.retryable = retryable;
    this.code = code;
  }
}

export type OwnerCrewScope = { space: string; home: string };

export type OwnerContext = {
  ownerId: string;
  host: OwnerHost;
  caller: OwnerCaller | null;
  crew?: OwnerCrewScope;
  client?: import("./writer-floor.js").OwnerClient;
  db: OwnerDb;
  jobs: OwnerJobs;
  env: Cloudflare.Env;
  storage: DurableObjectStorage;
  /** Only set on the history object, never on the owner's gate. */
  historyPrefix?: string;
  driveEpoch?: string;
  /** Per-call facts supplied by OwnerGate, never cached on a Drive catalog. */
  drive?: {
    linkedFileCopiesAllowed?: boolean;
    plan: { plan: import("@stella/contracts/billing-plans").BillingPlan; unlimited: boolean };
    devices: Map<string, string | null>;
    endShares(targets: readonly { path: string; folder: boolean }[]): void;
  };
  /** What Drive needs from outside its tables: the account's own, or the far end of a moved Drive's call. */
  driveOutside?(ctx: OwnerContext): import("./drive-outside.js").DriveOutside;
  waitUntil?(promise: Promise<void>): void;
  now: number;
};

export type OwnerViewContext = {
  ownerId: string;
  caller: OwnerCaller | null;
  db: OwnerDbReader;
  env: Cloudflare.Env;
  now: number;
};

export type GlobalContext = {
  caller: OwnerCaller;
  env: Cloudflare.Env;
  now: number;
};

export type OwnerCallDef<K extends CallName> = {
  scope: "owner";
  maxBodyBytes?: number;
  parse: Parser<CallArgs<K>>;
  handler: (ctx: OwnerContext, args: CallArgs<K>) => CallResult<K> | Promise<CallResult<K>>;
};

export type GlobalCallDef<K extends CallName> = {
  scope: "global";
  parse: Parser<CallArgs<K>>;
  handler: (ctx: GlobalContext, args: CallArgs<K>) => CallResult<K> | Promise<CallResult<K>>;
};

export type PublicContext = {
  caller: OwnerCaller | null;
  env: Cloudflare.Env;
  now: number;
  clientIp: string;
};

export type PublicCallDef<K extends CallName> = {
  scope: "public";
  parse: Parser<CallArgs<K>>;
  handler: (ctx: PublicContext, args: CallArgs<K>) => CallResult<K> | Promise<CallResult<K>>;
};

export type CallDef<K extends CallName> = OwnerCallDef<K> | GlobalCallDef<K> | PublicCallDef<K>;

export type ViewScope = { table: string; key: string };

export type ViewDef<K extends ViewName> = {
  parse: Parser<ViewArgs<K>>;
  key?: string;
  tables?: readonly string[];
  clock?: boolean;
  scopes?: (args: ViewArgs<K>) => readonly ViewScope[];
  read: (ctx: OwnerViewContext, args: ViewArgs<K>) => ViewResult<K>;
  /** Return undefined to take the synchronous hot path. Deferred reads send full values. Declare every invalidating table in tables. */
  readAsync?: (ctx: OwnerViewContext, args: ViewArgs<K>) => Promise<ViewResult<K>> | undefined;
};

export type JobDef = {
  run: (ctx: OwnerContext, payload: unknown) => void | Promise<void>;
  maxAttempts?: number;
};

export type InternalDef = (ctx: OwnerContext, args: unknown) => unknown;

export type OwnerInternalCall = (name: string, args: unknown) => Promise<unknown>;

export type OwnerCredentialKind = "chatgpt" | "provider" | "claude";

export type OwnerPurgeMode = "reset" | "delete";

export type PurgeDef = (
  ctx: OwnerContext,
  mode: OwnerPurgeMode,
) => PurgeResult | Promise<PurgeResult>;

/**
 * progressed: this pass got through a bounded slice and the next should follow at once, not after a backoff.
 * retryAt: nothing failed; the domain only waits for this time (an upload grant expiring) and needs no pass before it.
 */
export type PurgeResult = { pending: boolean; progressed?: boolean; retryAt?: number };

export type OwnerDomain = {
  name: string;
  migrations?: Migration[];
  calls?: { [K in CallName]?: CallDef<K> };
  views?: { [K in ViewName]?: ViewDef<K> };
  jobs?: Record<string, JobDef>;
  internal?: Record<string, InternalDef>;
  credentials?: Partial<Record<OwnerCredentialKind, InternalDef>>;
  purge?: PurgeDef;
};

export type OwnerRegistry = {
  migrations: Migration[];
  calls: Map<string, CallDef<CallName>>;
  views: Map<string, ViewDef<ViewName>>;
  jobs: Map<string, JobDef>;
  internal: Map<string, InternalDef>;
  credentials: Map<OwnerCredentialKind, InternalDef>;
  purges: Map<string, PurgeDef>;
};

export const createOwnerRegistry = (domains: OwnerDomain[]): OwnerRegistry => {
  const registry: OwnerRegistry = {
    migrations: [],
    calls: new Map(),
    views: new Map(),
    jobs: new Map(),
    internal: new Map(),
    credentials: new Map(),
    purges: new Map(),
  };
  const migrationIds = new Set<string>();
  for (const domain of domains) {
    for (const migration of domain.migrations ?? []) {
      if (migrationIds.has(migration.id)) {
        throw new Error(`Duplicate owner migration ${migration.id}.`);
      }
      migrationIds.add(migration.id);
      registry.migrations.push(migration);
    }
    for (const [name, def] of Object.entries(domain.calls ?? {})) {
      if (!def) continue;
      if (registry.calls.has(name)) throw new Error(`Duplicate call ${name}.`);
      registry.calls.set(name, def as CallDef<CallName>);
    }
    for (const [name, def] of Object.entries(domain.views ?? {})) {
      if (!def) continue;
      if (registry.views.has(name)) throw new Error(`Duplicate view ${name}.`);
      registry.views.set(name, def as ViewDef<ViewName>);
    }
    for (const [kind, def] of Object.entries(domain.jobs ?? {})) {
      if (registry.jobs.has(kind)) throw new Error(`Duplicate job ${kind}.`);
      registry.jobs.set(kind, def);
    }
    for (const [name, def] of Object.entries(domain.internal ?? {})) {
      if (registry.internal.has(name)) throw new Error(`Duplicate internal operation ${name}.`);
      registry.internal.set(name, def);
    }
    for (const [kind, def] of Object.entries(domain.credentials ?? {}) as [OwnerCredentialKind, InternalDef][]) {
      if (registry.credentials.has(kind)) throw new Error(`Duplicate credential ${kind}.`);
      registry.credentials.set(kind, def);
    }
    if (domain.purge) {
      if (registry.purges.has(domain.name)) throw new Error(`Duplicate purge for ${domain.name}.`);
      registry.purges.set(domain.name, domain.purge);
    }
  }
  return registry;
};
