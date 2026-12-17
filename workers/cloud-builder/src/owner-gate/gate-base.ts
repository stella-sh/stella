import { ConversationCalls } from "../conversation-calls.js";
import { releasingStub } from "../rpc-release.js";
import { OwnerHomeContextCache } from "../owner-home-context.js";
import type { ModelGatewayControl } from "../managed-request-cancellation.js";
import { DISPATCHES_PER_DRAIN, OwnerStore } from "../owner-store/store.js";
import { ownerRegistry } from "../owner-store/domains.js";
import type {
  OwnerHost,
  OwnerPurgeMode,
  OwnerRegistry,
} from "../owner-store/registry.js";
import { RpcError } from "../owner-store/errors.js";
import {
  SOCKET_KEEPALIVE_PING,
  SOCKET_KEEPALIVE_PONG,
} from "@stella/contracts/backend/protocol";
import { DurableObject } from "cloudflare:workers";
import { DeviceRequestRelay } from "../device-request-relay.js";
import type {
  AgentMessageDeviceOutcome,
  AgentStopDeviceOutcome,
  AgentStopDeviceReceipt,
} from "@stella/contracts/turn-plane/placement";
import { sha256Hex } from "@stella/contracts/turn-plane/pairing-proof";
import {
  type OwnerModelGrant,
  type OwnerModelGrantRevokeAllInput,
  OwnerModelGrantStore,
} from "../owner-model-grants.js";
import { MemoryPolicyError, OwnerMemoryPolicy } from "../memory-policy.js";
import {
  applyMemoryPolicyChange,
  readMemoryPolicy,
} from "../owner-store/domains/home.js";
import type {
  MemoryPolicy,
  MemoryPolicyChange,
} from "@stella/contracts/turn-plane/memory-policy";
import {
  OwnerFence,
  type OwnerFenceBeginInput,
  type OwnerFenceBeginResult,
} from "../owner-fence.js";
import {
  runTurnStateOwnerOperation,
  type TurnStateOwnerOp,
  type TurnStateOwnerResult,
} from "../turn-state-owner-routes.js";
import type {
  OwnerGateEnv,
  OwnerGateFenceLeaseRequest,
  OwnerGateFenceLeaseOutcome,
} from "./types.js";
import {
  OWNER_GATE_RUNNING_GRACE_MS,
  DEFAULT_TURN_TIMEOUT_MS,
  OWNER_MODEL_GRANT_FREEZE_TIMEOUT_MS,
  CLOUD_CHAT_READER_PREPARE_TIMEOUT_MS,
  CLOUD_CHAT_READER_PREPARE_CACHE_MAX,
  GATEWAY_PREPARE_TIMEOUT_MS,
  WORLD_MEMORY_EMPTY_KEY,
} from "./constants.js";
import {
  DDL,
  DISPATCH_STATE_CHECK,
  dispatchesCopySql,
  dispatchesTableDdl,
} from "./schema.js";
import { withTimeout, log } from "./support.js";

/** How long an in-turn drain of due owner jobs has before its backstop alarm runs them instead. */
const SOON_DRAIN_BACKSTOP_MS = 10_000;

export abstract class OwnerGateBase extends DurableObject<OwnerGateEnv> {
  protected schemaReady = false;
  protected readonly steerAcks = new Map<
    string,
    (delivered: boolean) => void
  >();
  protected readonly localAgentMessageAcks = new Map<
    string,
    (outcome: AgentMessageDeviceOutcome) => void
  >();
  protected readonly localAgentStopAcks = new Map<
    string,
    (outcome: AgentStopDeviceOutcome, receipt?: AgentStopDeviceReceipt) => void
  >();
  protected deviceRequestRelayState?: DeviceRequestRelay;
  protected ownerStoreState?: OwnerStore;
  protected ownerHostState?: OwnerHost;

  protected gatewayOwnerPreparation?: Promise<void>;
  protected memoryPolicyState?: OwnerMemoryPolicy;
  protected homeContextState?: OwnerHomeContextCache;

  protected ownerModelGrantState?: OwnerModelGrantStore;
  protected ownerFenceState?: OwnerFence;
  protected cloudChatReaderPreparationState?: Map<string, Promise<void>>;
  protected cloudChatReaderPreparedState?: Set<string>;

  protected readonly conversationCalls: ConversationCalls;

  constructor(ctx: DurableObjectState, env: OwnerGateEnv) {
    const calls = new ConversationCalls(ctx);
    super(ctx, calls.bind(env));
    this.conversationCalls = calls;
    if (ctx.storage.kv.get<number>(WORLD_MEMORY_EMPTY_KEY) === undefined) {
      const hasTables =
        ctx.storage.sql
          .exec<{ present: number }>(
            "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' LIMIT 1",
          )
          .toArray().length > 0;
      ctx.storage.kv.put(WORLD_MEMORY_EMPTY_KEY, hasTables ? 0 : 1);
    }
    try {
      ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(
          SOCKET_KEEPALIVE_PING,
          SOCKET_KEEPALIVE_PONG,
        ),
      );
    } catch (error) {
      log("error", "owner_gate_autoresponse_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  protected isWorldMemoryEmpty(): boolean {
    return this.ctx.storage.kv.get<number>(WORLD_MEMORY_EMPTY_KEY) === 1;
  }

  protected clearWorldMemoryEmpty(): void {
    if (this.ctx.storage.kv.get<number>(WORLD_MEMORY_EMPTY_KEY) === 1) {
      this.ctx.storage.kv.put(WORLD_MEMORY_EMPTY_KEY, 0);
    }
  }

  protected backendRegistry(): OwnerRegistry {
    return ownerRegistry;
  }

  protected async billingWrite<T>(
    write: (ctx: ReturnType<OwnerStore["context"]>) => T | Promise<T>,
  ): Promise<T> {
    const store = this.ownerStore();
    try {
      return await write(store.context(null));
    } finally {
      store.flush();
      await this.flushScheduledJobs("billing_write", Date.now());
    }
  }

  /** Purge requests with a pass running in this object right now (in memory: a restart ends every pass). */
  private readonly runningPurges = new Map<string, number>();

  protected async purgeOwnerPass(
    mode: OwnerPurgeMode,
    requestId: string,
  ): Promise<{ pending: string[]; progressed?: boolean; retryAt?: number }> {
    const { runOwnerPurge } = await import("../owner-purge.js");
    this.runningPurges.set(requestId, (this.runningPurges.get(requestId) ?? 0) + 1);
    try {
      return await this.runOwnerPurgePass(runOwnerPurge, mode, requestId);
    } finally {
      const left = (this.runningPurges.get(requestId) ?? 1) - 1;
      if (left > 0) this.runningPurges.set(requestId, left);
      else this.runningPurges.delete(requestId);
    }
  }

  private async runOwnerPurgePass(
    runOwnerPurge: typeof import("../owner-purge.js").runOwnerPurge,
    mode: OwnerPurgeMode,
    requestId: string,
  ): Promise<{ pending: string[]; progressed?: boolean; retryAt?: number }> {
    return await runOwnerPurge({
      env: this.env as unknown as import("../build-session/shared/env.js").Env,
      ownerId: this.ownerId(),
      mode,
      requestId,
      slackConversations: () => this.ownerStore().context(null).db
        .all<{ conversation_id: string }>("SELECT conversation_id FROM conversations WHERE conversation_id LIKE 'slack-%'")
        .map(({ conversation_id }) => conversation_id),
      purgeOwnerData: () => this.purgeOwnerData({ mode }),
      eraseOwnerDatabase: () => this.eraseOwnerDatabase(),
      fence: {
        begin: (input) => this.beginOwnerFence(input),
        assertBlocked: (generation) =>
          this.ownerFence().assertBlocked(generation),
        release: (generation) => this.ownerFence().release(generation),
        purgeTurnState: (generation) =>
          this.runTurnStateOperation("purge", {
            schemaVersion: 1,
            generation,
            ownerId: this.ownerId(),
          }),
      },
    });
  }

  protected homeContextCache() {
    return (this.homeContextState ??= new OwnerHomeContextCache(
      this.ctx.storage,
    ));
  }

  protected modelGrants(): OwnerModelGrantStore {
    return (this.ownerModelGrantState ??= new OwnerModelGrantStore(
      this.ctx,
      this.ownerId(),
    ));
  }

  protected prepareCloudChatReader(
    sessions: NonNullable<OwnerGateEnv["ORCHESTRATOR_SESSIONS"]>,
    conversationId: string,
  ): Promise<string | undefined> {
    const preparations = (this.cloudChatReaderPreparationState ??= new Map<
      string,
      Promise<void>
    >());
    const prepared = (this.cloudChatReaderPreparedState ??= new Set<string>());
    if (prepared.has(conversationId)) return Promise.resolve(undefined);
    const existing = preparations.get(conversationId);
    if (existing) return existing.then(() => undefined);
    const preparation = withTimeout(
      (
        releasingStub(sessions.getByName(conversationId)) as unknown as {
          prepareCloudChatReader(): Promise<unknown>;
        }
      ).prepareCloudChatReader(),
      CLOUD_CHAT_READER_PREPARE_TIMEOUT_MS,
      "Cloud chat reader preparation timed out.",
    )
      .then((readerId) =>
        typeof readerId === "string" &&
        readerId.length > 0 &&
        readerId.length <= 512
          ? readerId
          : undefined,
      )
      .catch(() => undefined);
    const completion = preparation
      .then((readerId) => {
        if (readerId === undefined) return;
        if (prepared.size >= CLOUD_CHAT_READER_PREPARE_CACHE_MAX) {
          const oldest = prepared.values().next().value;
          if (oldest !== undefined) prepared.delete(oldest);
        }
        prepared.add(conversationId);
      })
      .finally(() => {
        if (preparations.get(conversationId) === completion)
          preparations.delete(conversationId);
      });
    preparations.set(conversationId, completion);
    return preparation;
  }

  protected async revokeModelReaders(
    args: Omit<OwnerModelGrantRevokeAllInput, "freeze">,
  ): Promise<void> {
    const sessions = this.env.ORCHESTRATOR_SESSIONS;
    await this.modelGrants().revokeAll({
      ...args,
      freeze: async (request) => {
        if (!sessions)
          throw new Error("Conversation execution is not configured.");
        await withTimeout(
          releasingStub(
            sessions.getByName(request.conversationId),
          ).freezeOwnerModelGrants(request),
          OWNER_MODEL_GRANT_FREEZE_TIMEOUT_MS,
          "Owner model grant freeze timed out.",
        );
      },
    });
  }

  protected ownerFence(): OwnerFence {
    return (this.ownerFenceState ??= new OwnerFence(this.ctx, this.ownerId()));
  }

  protected async runTurnStateOperation(
    op: TurnStateOwnerOp,
    body: Record<string, unknown>,
  ): Promise<TurnStateOwnerResult> {
    return await runTurnStateOwnerOperation({
      op,
      body,
      scopedOwnerId: this.ownerId(),
      storage: this.ctx.storage,
      leases: this.ownerFence().leases(),
      bucket: this.env.BACKUP_BUCKET,
    });
  }

  protected async issueModelGrant(args: {
    ownerId: string;
    ownerGeneration: string;
    conversationId: string;
    readerId: string;
    turnId: string;
    leaseId: string;
    fenceGeneration: string;
    policy: MemoryPolicy;
    expiresAt: number;
  }): Promise<OwnerModelGrant> {
    return await this.memoryPolicy().authorizeGrant(
      args.policy,
      args.fenceGeneration,
      async () => {
        const lease = this.ownerFence().leases().activeLease(args.leaseId);
        const sessions = this.env.ORCHESTRATOR_SESSIONS;
        if (
          !lease ||
          !sessions ||
          lease.ownerId !== args.ownerId ||
          lease.ownerGeneration !== args.ownerGeneration ||
          lease.turnId !== args.turnId ||
          lease.sessionId !==
            sessions.idFromName(args.conversationId).toString() ||
          lease.reservationGeneration !== args.fenceGeneration ||
          lease.expiresAt !== args.expiresAt ||
          lease.namespace !== "orchestrator" ||
          lease.role !== "orchestrator"
        )
          throw new MemoryPolicyError("OWNER_FENCE_CHANGED");
        await this.modelGrants().registerReader({
          conversationId: args.conversationId,
          readerId: args.readerId,
        });
        const result = await this.modelGrants().issueGrant({
          ownerId: args.ownerId,
          ownerGeneration: args.ownerGeneration,
          conversationId: args.conversationId,
          readerId: args.readerId,
          turnId: args.turnId,
          leaseId: args.leaseId,
          fenceGeneration: args.fenceGeneration,
          memoryPolicy: args.policy,
          expiresAt: args.expiresAt,
          grantId: `${args.leaseId}:${args.readerId}:${args.expiresAt}`,
        });
        if (result.status !== "issued" && result.status !== "replayed")
          throw new MemoryPolicyError("OWNER_MODEL_GRANT_UNAVAILABLE", 503);
        return result.grant;
      },
    );
  }

  protected memoryPolicy(): OwnerMemoryPolicy {
    return (this.memoryPolicyState ??= new OwnerMemoryPolicy(
      this.ctx,
      this.ownerId(),
      {
        read: async (ownerGeneration) => {
          try {
            return readMemoryPolicy(
              this.ownerStore().context(null).db,
              ownerGeneration,
            );
          } catch (error) {
            throw new MemoryPolicyError(
              error instanceof RpcError
                ? (error.reason ?? error.code)
                : "MEMORY_POLICY_UNAVAILABLE",
              503,
            );
          }
        },
        apply: async (change) => {
          try {
            await this.billingWrite((ctx) =>
              applyMemoryPolicyChange(ctx, change),
            );
          } catch (error) {
            if (error instanceof RpcError && !error.retryable) {
              throw new MemoryPolicyError(
                error.reason ?? error.code,
                400,
                error.message,
              );
            }
            throw new MemoryPolicyError("MEMORY_POLICY_UNAVAILABLE", 503);
          }
        },
      },
      {
        issuanceOpen: () => this.modelGrants().issuanceOpen(),
        revokeReaders: (change) =>
          this.revokeModelReaders({
            operationId: change.requestId,
            ownerGeneration: change.expectedOwnerGeneration,
            reason:
              change.kind === "wipe" ? "memory_wipe" : "memory_policy_change",
          }),
      },
    ));
  }

  protected async changeMemoryPolicyForCall(
    change: MemoryPolicyChange,
  ): Promise<void> {
    const result = await this.changeMemoryPolicy(change);
    if (result.ok) return;
    throw result.code === "BAD_REQUEST"
      ? new RpcError("BAD_REQUEST", result.message)
      : result.status === 400
        ? new RpcError("CONFLICT", result.message, {
            reason: result.code,
            retryable: false,
          })
        : result.status === 503
          ? new RpcError(
              "UNAVAILABLE",
              "Cloud memory settings are still being applied. Try again.",
              { reason: result.code },
            )
          : new RpcError(
              "CONFLICT",
              "Cloud memory settings are still being applied. Try again.",
              {
                reason: result.code,
                retryable: true,
                retryAfterMs: 2_000,
              },
            );
  }

  protected ownerId(): string {
    const name = this.ctx.id.name ?? "";
    if (!name)
      throw new Error("Owner gate objects must be addressed by owner id.");
    return name;
  }

  protected prepareGatewayOwner(): void {
    if (this.gatewayOwnerPreparation) return;
    const control = this.env.MODEL_GATEWAY_CONTROL;
    if (!control) return;
    const ownerId = this.ownerId();
    const preparation = withTimeout(
      Promise.resolve().then(() =>
        (control as ModelGatewayControl & Fetcher).prepareOwner({ ownerId }),
      ),
      GATEWAY_PREPARE_TIMEOUT_MS,
      "Model gateway owner preparation timed out.",
    ).catch((error) => {
      if (this.gatewayOwnerPreparation === preparation) {
        this.gatewayOwnerPreparation = undefined;
      }
      log("error", "owner_gateway_preparation_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
    this.gatewayOwnerPreparation = preparation;
    this.ctx.waitUntil(preparation);
  }

  protected ensureSchema(): void {
    if (this.schemaReady) return;
    const startedAt = performance.now();
    const sql = this.ctx.storage.sql;
    let currentVersion = 0;
    try {
      currentVersion =
        sql
          .exec<{ version: number }>(
            "SELECT version FROM gate_schema_state WHERE id = 1",
          )
          .toArray()[0]?.version ?? 0;
    } catch {
      sql.exec(
        "CREATE TABLE IF NOT EXISTS gate_schema_state (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
      );
      currentVersion = 0;
    }
    if (currentVersion < 1) {
      sql.exec(
        "CREATE TABLE IF NOT EXISTS gate_schema_state (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
      );
      for (const statement of DDL) sql.exec(statement);
      const dispatchColumns = sql
        .exec<{ name: string }>("PRAGMA table_info(dispatches)")
        .toArray();
      if (!dispatchColumns.some((column) => column.name === "result_json")) {
        sql.exec("ALTER TABLE dispatches ADD COLUMN result_json TEXT");
      }
      const presenceColumns = sql
        .exec<{ name: string }>("PRAGMA table_info(device_presence)")
        .toArray();
      if (!presenceColumns.some((column) => column.name === "antigravity_models")) {
        sql.exec("ALTER TABLE device_presence ADD COLUMN antigravity_models TEXT");
      }
      this.migrateDispatchStateCheck();
      sql.exec(
        "INSERT INTO gate_schema_state (id, version) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET version = excluded.version",
      );
    }
    if (currentVersion < 2) {
      const containerColumns = sql
        .exec<{ name: string }>("PRAGMA table_info(agent_containers)")
        .toArray();
      if (!containerColumns.some((column) => column.name === "holder")) {
        sql.exec("ALTER TABLE agent_containers ADD COLUMN holder TEXT");
      }
      sql.exec(
        "INSERT INTO gate_schema_state (id, version) VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET version = excluded.version",
      );
    }
    if (currentVersion < 3) {
      sql.exec(
        `CREATE INDEX IF NOT EXISTS dispatches_cloud_turn
           ON dispatches(cloud_turn_id)
           WHERE cloud_turn_id IS NOT NULL`,
      );
      sql.exec(
        "INSERT INTO gate_schema_state (id, version) VALUES (1, 3) ON CONFLICT (id) DO UPDATE SET version = excluded.version",
      );
    }
    if (currentVersion < 4) {
      const presenceColumns = sql
        .exec<{ name: string }>("PRAGMA table_info(device_presence)")
        .toArray();
      if (!presenceColumns.some((column) => column.name === "restarting_until")) {
        sql.exec("ALTER TABLE device_presence ADD COLUMN restarting_until INTEGER");
      }
      sql.exec(
        "INSERT INTO gate_schema_state (id, version) VALUES (1, 4) ON CONFLICT (id) DO UPDATE SET version = excluded.version",
      );
    }
    if (currentVersion < 5) {
      const presenceColumns = sql
        .exec<{ name: string }>("PRAGMA table_info(device_presence)")
        .toArray();
      if (!presenceColumns.some((column) => column.name === "top_tier_plans")) {
        sql.exec("ALTER TABLE device_presence ADD COLUMN top_tier_plans TEXT");
      }
      sql.exec(
        "INSERT INTO gate_schema_state (id, version) VALUES (1, 5) ON CONFLICT (id) DO UPDATE SET version = excluded.version",
      );
    }
    if (currentVersion < 6) {
      const presenceColumns = sql
        .exec<{ name: string }>("PRAGMA table_info(device_presence)")
        .toArray();
      if (!presenceColumns.some((column) => column.name === "machine_load")) {
        sql.exec("ALTER TABLE device_presence ADD COLUMN machine_load TEXT");
      }
      sql.exec(
        "INSERT INTO gate_schema_state (id, version) VALUES (1, 6) ON CONFLICT (id) DO UPDATE SET version = excluded.version",
      );
    }
    this.schemaReady = true;
    const schemaMs = Math.round(performance.now() - startedAt);
    if (schemaMs >= 50) {
      log("info", "owner_gate_wake_timing", {
        schemaMs,
        totalMs: schemaMs,
      });
    }
  }

  private migrateDispatchStateCheck(): void {
    const sql = this.ctx.storage.sql;
    const created =
      sql
        .exec<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'dispatches'",
        )
        .toArray()[0]?.sql ?? "";
    if (created.includes(DISPATCH_STATE_CHECK)) return;
    const columnsOf = (table: string) =>
      sql
        .exec<{ name: string }>(`PRAGMA table_info(${table})`)
        .toArray()
        .map((column) => column.name);
    let rows = 0;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DROP TABLE IF EXISTS dispatches_next");
      sql.exec(dispatchesTableDdl("dispatches_next"));
      const kept = new Set(columnsOf("dispatches"));
      sql.exec(
        dispatchesCopySql(
          "dispatches",
          "dispatches_next",
          columnsOf("dispatches_next").filter((column) => kept.has(column)),
        ),
      );
      rows = sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM dispatches_next")
        .one().count;
      sql.exec("DROP TABLE dispatches");
      sql.exec("ALTER TABLE dispatches_next RENAME TO dispatches");
      for (const statement of DDL) sql.exec(statement);
    });
    log("info", "owner_gate_dispatch_state_check_added", { rows });
  }

  protected turnTimeoutMs(): number {
    const parsed = Number(this.env.TURN_TIMEOUT_MS ?? "");
    return Number.isSafeInteger(parsed) && parsed > 0
      ? parsed
      : DEFAULT_TURN_TIMEOUT_MS;
  }

  protected async registerFenceLease(
    lease: OwnerGateFenceLeaseRequest,
  ): Promise<OwnerGateFenceLeaseOutcome> {
    const result = await this.ownerFence().register({
      ...lease,
      ownerId: this.ownerId(),
    });
    return result.ok
      ? {
          status: "registered",
          generation: result.generation,
          expiresAt: result.expiresAt,
        }
      : {
          status: "refused",
          httpStatus: result.status,
          ...(result.code ? { code: result.code } : {}),
          error: result.error,
        };
  }

  protected prune(now: number): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM running WHERE started_at < ?`,
      now - (this.turnTimeoutMs() + OWNER_GATE_RUNNING_GRACE_MS),
    );
  }

  protected async beginOwnerFence(
    input: OwnerFenceBeginInput,
  ): Promise<OwnerFenceBeginResult> {
    const body = {
      mode: input.mode,
      requestId: input.requestId,
      ownerId: input.ownerId,
    };
    const outcome = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        const operationId = await sha256Hex(
          JSON.stringify({ path: "begin", body }),
        );
        const result = await this.ownerFence().begin(
          body,
          async () => {
            await this.modelGrants().beginFenceBarrier({
              operationId,
              path: "begin",
              body,
            });
            await this.revokeModelReaders({
              operationId,
              reason: "owner_purge",
            });
          },
          Date.now(),
          {
            holderRunning: async (holder) =>
              this.runningPurges.has(holder) ||
              ((await this.modelGrants().pendingFenceBarrier())?.body as { requestId?: unknown } | undefined)?.requestId === holder,
          },
        );
        await this.modelGrants().completeFenceBarrier(operationId);
        return { ok: true as const, result };
      } catch (error) {
        return { ok: false as const, error };
      } finally {
        this.invalidateAlarmAndPendingCaches();
      }
    });
    if (!outcome.ok) throw outcome.error;
    return outcome.result;
  }

  protected invalidateAlarmAndPendingCaches(): void {}

  /** Loads the alarm guard's held job kinds into the store before a drain. */
  protected async loadJobHolds(_now: number): Promise<void> {}

  private dueJobsDrain: Promise<void> | null = null;
  private pendingSoonDrain: Promise<void> | null = null;
  private pendingSoonRerun = false;

  protected async drainDueJobsSerialized<T>(run: () => Promise<T>): Promise<T> {
    const prior = this.dueJobsDrain;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior ? prior.then(() => mine) : mine;
    this.dueJobsDrain = tail;
    if (prior) await prior;
    try {
      await this.loadJobHolds(Date.now());
      return await run();
    } finally {
      release();
      if (this.dueJobsDrain === tail) this.dueJobsDrain = null;
    }
  }

  protected runDueJobsNow(name: string): Promise<void> {
    if (this.pendingSoonDrain) {
      this.pendingSoonRerun = true;
      return this.pendingSoonDrain;
    }
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        // Coalesced reruns still belong to this same request.
        let dispatchesLeft = DISPATCHES_PER_DRAIN;
        do {
          this.pendingSoonRerun = false;
          dispatchesLeft = await this.drainDueJobsSerialized(() =>
            this.ownerStore().runDueJobs(Date.now(), dispatchesLeft),
          );
        } while (this.pendingSoonRerun && dispatchesLeft > 0);
      } catch (error) {
        log("error", "owner_jobs_soon_failed", {
          name,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (this.pendingSoonDrain === task) this.pendingSoonDrain = null;
        await this.scheduleAlarm(Date.now());
      }
    })();
    this.pendingSoonDrain = task;
    return task;
  }

  /**
   * The alarm's drain. Requests from other objects that want jobs run while it works join it, as they join an in-turn
   * drain, so a busy owner keeps draining from this request of its own instead of arming the alarm again for each.
   */
  protected async drainDueJobsFromAlarm(now: number): Promise<void> {
    if (this.pendingSoonDrain) await this.pendingSoonDrain.catch(() => undefined);
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        this.pendingSoonRerun = false;
        await this.drainDueJobsSerialized(() => this.ownerStore().onAlarm(now));
        let dispatchesLeft = DISPATCHES_PER_DRAIN;
        while (this.pendingSoonRerun && dispatchesLeft > 0) {
          this.pendingSoonRerun = false;
          dispatchesLeft = await this.drainDueJobsSerialized(() =>
            this.ownerStore().runDueJobs(Date.now(), dispatchesLeft),
          );
        }
      } finally {
        if (this.pendingSoonDrain === task) this.pendingSoonDrain = null;
      }
    })();
    this.pendingSoonDrain = task;
    await task;
  }

  protected async flushScheduledJobs(
    name: string,
    now = Date.now(),
    options?: { alwaysScheduleAlarm?: boolean; fromObject?: boolean },
  ): Promise<void> {
    const store = this.ownerStore();
    const wantedSoon = store.consumeJobsWantedSoon(now);
    const deadlinesDirty = store.consumeDeadlinesDirty();
    // A drain inside a request from another object would run its jobs one level deeper than that request, and those
    // jobs call objects that call back here: with many agents working the chain reached Cloudflare's subrequest depth
    // limit and their calls and reports failed. Such a request joins a drain already running or leaves it to the
    // alarm, a request of its own; the user's own requests still drain at once.
    if (wantedSoon && options?.fromObject && !this.pendingSoonDrain) {
      await this.scheduleAlarm(now);
      return;
    }
    if (wantedSoon) {
      // Drain immediately in-turn; runDueJobsNow's finally block calls scheduleAlarm(Date.now())
      // after due rows are deleted, avoiding spurious 1s alarms and hot-streak backoff. A durable
      // backstop alarm goes first: if this object dies mid-drain (deploy, reset, eviction), nothing
      // else would come back for the due rows until some unrelated write.
      await this.armSoonDrainBackstop(now + SOON_DRAIN_BACKSTOP_MS);
      this.ctx.waitUntil(this.runDueJobsNow(name));
      return;
    }
    if (deadlinesDirty || options?.alwaysScheduleAlarm) {
      await this.scheduleAlarm(now);
    }
  }

  abstract ownerStore(): OwnerStore;
  abstract changeMemoryPolicy(
    change: MemoryPolicyChange,
  ): Promise<
    { ok: true } | { ok: false; code: string; status: number; message: string }
  >;
  abstract purgeOwnerData(input: {
    mode: OwnerPurgeMode;
  }): Promise<{ pending: string[]; progressed: boolean; retryAt?: number }>;
  abstract eraseOwnerDatabase(): Promise<{ done: boolean; waiting?: "stripe" }>;
  /** Makes sure an alarm fires no later than `at`, subject to minimum-delay guard (never delayed by non-urgent alarm-rate caps). */
  protected abstract armSoonDrainBackstop(at: number): Promise<void>;
  protected abstract scheduleAlarm(
    now: number,
    options?: {
      preserveExisting?: boolean;
      afterAlarm?: boolean;
    },
  ): Promise<void>;
}
