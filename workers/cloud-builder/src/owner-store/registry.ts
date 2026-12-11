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
  snapshot(): Promise<OwnerSnapshot>;
  dispatchAgentTurn(input: AgentTurnDispatch): Promise<void>;
  deviceDestinations(): Promise<import("@stella/contracts/turn-plane/placement").DeviceDestination[]>;
  dispatchDeviceAgentTurn(input: DeviceAgentTurnDispatch): Promise<{ dispatchId: string }>;
  steerAgentTurn(input: {
    threadId: string;
    conversationId: string;
    ownerGeneration: string;
    messageId: string;
    text: string;
    /** The attempt the message is offered to: a container running any other refuses it. */
    expected?: { turnId: string; attemptGeneration: number };
  }): Promise<null | {
    attemptGeneration: number;
    /** It reached a container's attempt inbox, not the model: delivered only on that attempt's receipt. */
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
        /** Refused before it reached the computer: nothing of it started there. */
        notSent?: true;
      }
  >;
  stopLocalAgent(input: LocalAgentStop): Promise<{
    outcome: import("@stella/contracts/turn-plane/placement").AgentStopDeviceOutcome | "unreachable" | "timeout";
    receipt?: import("@stella/contracts/turn-plane/placement").AgentStopDeviceReceipt;
  }>;
  controlHarnessAgent(input: HarnessAgentControl): Promise<{
    outcome: "steered" | "resumed" | "stopped" | "not_running" | "not_found";
  }>;
  cancelDeviceAgentTurn(input: {
    dispatchId: string;
    cancelRequestId: string;
    reason: string;
  }): Promise<void>;
  deliverAgentCompletion(input: AgentCompletionDelivery): Promise<void>;
  agentReportTarget(input: { conversationId: string; ownerGeneration: string }): Promise<AgentReportTarget>;
  cancelAgentTurn(input: {
    threadId: string;
    conversationId: string;
    turnId: string;
    attemptGeneration: number;
    ownerGeneration: string;
    cancelRequestId: string;
  }): Promise<"canceled" | "changed">;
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
    /** Post only while the journal is still empty; true (nothing posted) once it isn't. */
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
  }): Promise<void>;
  /** The conversation's turns between `since` and `until` that the user didn't start, and how many of them posted something the user sees. */
  conversationBackgroundTurns(input: {
    conversationId: string;
    ownerGeneration: string;
    since: number;
    until: number;
  }): Promise<{ background: number; posted: number }>;
  startAgentMessageTurn(input: {
    ownerGeneration: string;
    conversationId: string;
    clientMsgId: string;
    prompt: string;
    execution?: import("@stella/contracts/agent-engine").CloudExecutionSelection;
  }): Promise<void>;
  startScheduledTurn(input: ScheduledTurnStart): Promise<ScheduledTurnStarted>;
  purgeOwner(mode: OwnerPurgeMode, requestId: string): Promise<{ pending: string[] }>;
};

export type LocalAgentMessage = {
  deviceId: string;
  threadId: string;
  ownerGeneration: string;
  messageId: string;
  text: string;
  sender?: AgentInputSender;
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
  /** `ownPlan`: a built-in upkeep task; a computer runs it only on the user's own plan. */
  agent?: { description: string; ownPlan?: true };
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
  /** Views the task wrote since its last message to Stella (`withAgentViews`). */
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
  /** What the calling HTTP client said it understands; absent for internal callers. See `requireClientCapability`. */
  client?: import("./writer-floor.js").OwnerClient;
  db: OwnerDb;
  jobs: OwnerJobs;
  env: Cloudflare.Env;
  storage: DurableObjectStorage;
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
  /** For a view whose value is a list of rows: the field naming each row, so changes go out as patches. */
  key?: string;
  /**
   * Complete set of SQLite tables this view may read, used on a cold wake (before the view has run
   * in this isolate) to avoid re-evaluating unrelated views. `trackingReader` still records every
   * table read at runtime and replaces this set once evaluated.
   */
  tables?: readonly string[];
  /** True when the view's output depends on wall clock (`ctx.now`) and must refresh on clock ticks. */
  clock?: boolean;
  /**
   * Optional fine-grained invalidation scopes for tables that support scoped writes: when a flush
   * knows the exact scope keys written for a table, a view whose scope keys do not intersect can be
   * skipped safely. Any unscoped write to that table falls back to invalidating all views on it.
   */
  scopes?: (args: ViewArgs<K>) => readonly ViewScope[];
  read: (ctx: OwnerViewContext, args: ViewArgs<K>) => ViewResult<K>;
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
) => { pending: boolean } | Promise<{ pending: boolean }>;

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
