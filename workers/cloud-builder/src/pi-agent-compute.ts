import type { AttachedResultStore } from "./attached-result.js";
import { retryAfterDeploy } from "./agent-failure-diagnostic.js";
import { builderServiceSecret } from "./secret-rotation.js";
import { CODE_WAKE_PATH, type AgentBackgroundWork } from "@stella/executor-cloud/code-wake-protocol";
import { issueCodeWakeCapability } from "./code-wake-capability.js";
import type {
  AttachedToolControlResponse,
  AttachedToolUnsaved,
  SerializedAgentToolResult,
} from "@stella/executor-cloud/attached-tool-protocol";
import {
  ATTACHED_TOOL_MAX_LINKED_PATHS,
  ATTACHED_TOOL_PROTOCOL_VERSION,
  attachedToolFingerprint,
  attachedToolPathsForDirectory,
  isAttachedCardToolName,
  isAttachedToolName,
} from "@stella/executor-cloud/attached-tool-protocol";
import {
  acquireAgentContainerSlot,
  agentContainerHandle,
  agentContainerSize,
  materializeAgentWorld,
  openAgentSession,
  piAgentContainerSizeKeys,
  piAgentThreadSandboxKey,
  probeAgentContainerPressure,
  releaseAgentContainer,
  releaseAgentContainerSlot,
  type AgentContainerPressure,
} from "./agent-container.js";
import { executorSessionEnvironment } from "./executor-session-env.js";
import { CloudHomeStore, gateHomeControl } from "./cloud-home-store.js";
import {
  materializeCloudSkillSnapshot,
  materializedCloudSkillCatalogFor,
  mirrorCloudSkillsIntoHome,
  skillsCatalogDigest,
} from "./cloud-skill-materializer.js";
import { slackSkillCatalog } from "./slack/workspace.js";
import { turnBrokerCredentialsPath } from "./build-session/shared/keys.js";
import type { ExecutionSession, SandboxHandle } from "./sandbox-client.js";
import {
  issueTurnBrokerCredential,
  revokeTurnBrokerCredential,
  TURN_BROKER_MAX_TTL_MS,
  turnBrokerStorageKey,
  type TurnBrokerRecord,
} from "./turn-credential-broker.js";
import { prepareSlackPreviews } from "./slack/previews.js";
import { prepareSlackRepo } from "./slack/repo-clone.js";
import { egressForConversation, prepareSlackEnvironment, slackEnvironmentsEnabled } from "./slack/environment.js";
import { isSlackConversationId } from "./slack/conversation-id.js";
import { conversationWorldName } from "./slack/scope.js";
import { startTurnExecution } from "./turn-cancellation.js";
import { defaultStandardInstanceSize, type InstanceSize } from "./instance-size.js";
import { resolveSandboxIdleTimeoutMs } from "./sandbox-lifecycle.js";
import { issueWorldCapability } from "./world-capability.js";
import { agentSandboxId, turnSaveKey, WORLD_ROOT, worldName } from "./workspace.js";
import { CLOUD_DRIVE_VIEW_MISSING_ERROR } from "@stella/contracts/cloud-tool-home";
import { DRIVE_VIEW_MOUNTED_SCRIPT } from "./sandbox-drive-view.js";

export type PiComputeEnv = Pick<
  Cloudflare.Env,
  "OWNER_GATES" | "WORLDS" | "BUILDER_SERVICE_SECRET"
> &
  Partial<Pick<Cloudflare.Env, "AGENT_HOME" | "Sandbox" | "SANDBOX_IDLE_TIMEOUT_MS" | "SANDBOX_STANDARD_TIER" | "CLOUD_BUILDER_PUBLIC_URL" | "DB" | "BETTER_AUTH_SECRET">>;

export type PiComputeOwner = { ownerId: string; ownerGeneration: string; conversationId: string };

export type PiComputeHost = AttachedResultStore & {
  env: PiComputeEnv;
  storage: DurableObjectStorage;
  log(event: string, fields: Record<string, unknown>): void;
  claimAgentSpare?(
    owner: PiComputeOwner,
    threadId: string,
    ask: { holder: string; size: InstanceSize; attempt: number },
  ): Promise<{ sandboxId: string; slotAcquired?: boolean } | null>;
  afterContainerSlotAcquired?(owner: PiComputeOwner, threadId: string): void;
};

export type PiComputeRecord = {
  version: 1;
  owner: PiComputeOwner;
  turnId: string;
  attemptGeneration: number;
  sandboxId: string;
  sessionId: string;
  daemonDirectory: string;
  size?: InstanceSize;
  threadId?: string;
};

export type PiWorkspaceCall = {
  toolCallId: string;
  toolName: string;
  params: Record<string, unknown>;
  resume?: boolean;
};

export type PiComputeLease = {
  readonly record: PiComputeRecord;
  readonly ready: Promise<void>;
  readonly stale: boolean;
  readonly lost: boolean;
  call(call: PiWorkspaceCall): Promise<SerializedAgentToolResult | "not_dispatched">;
  quiesce(linkedPaths: readonly string[]): Promise<{
    deliveredFiles: readonly string[];
    settled: boolean;
    background?: AgentBackgroundWork;
    unsaved?: AttachedToolUnsaved;
  }>;
  codeWakers(): Promise<readonly string[] | undefined>;
  probePressure(): Promise<AgentContainerPressure | undefined>;
  release(options?: { warm?: boolean; background?: AgentBackgroundWork }): Promise<void>;
  readonly expiresAt: number;
  abort(reason?: unknown): void;
};

export const piBrokerSessionId = (conversationId: string): string => `pi:${conversationId}`;

const generationKey = (agentConversationId: number) => `piComputeGen:${agentConversationId}`;

export const piComputeKey = (agentConversationId: number) => `piCompute:${agentConversationId}`;

export type PiUnsavedRecord = { record: PiComputeRecord; unsaved: AttachedToolUnsaved };
export const PI_UNSAVED_PREFIX = "piUnsaved:";
const piUnsavedKey = (record: PiComputeRecord) => `${PI_UNSAVED_PREFIX}${record.sessionId}`;

export const replayPiUnsaved = async (host: PiComputeHost): Promise<void> => {
  const owed = await host.storage.list<PiUnsavedRecord>({ prefix: PI_UNSAVED_PREFIX });
  for (const [key, { record, unsaved }] of owed) {
    try {
      await releasePiCompute(host, record, { warm: true, unsaved });
      await host.storage.delete(key);
      host.log("pi_agent_unsaved_replayed", { threadId: record.threadId, turnId: record.turnId });
    } catch (error) {
      host.log("pi_agent_unsaved_replay_failed", {
        threadId: record.threadId,
        message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
      });
    }
  }
};

const CREDENTIAL_TTL_MS = Math.min(TURN_BROKER_MAX_TTL_MS, 30 * 60_000);
const COMMAND_TIMEOUT_MS = 15 * 60_000;
const PENDING_JOIN_MS = COMMAND_TIMEOUT_MS + 60_000;
const PENDING_POLL_MS = 1_000;
const SAVE_RETRY_WAITS_MS = [5_000, 15_000, 40_000] as const;

const unsavedOf = (response: AttachedToolControlResponse): AttachedToolUnsaved | undefined => {
  if (response.status === "quiesced") return response.unsaved;
  if (response.status !== "failed") return undefined;
  const reason = `The workspace did not confirm its save: ${response.error}`.slice(0, 4_000);
  return { world: reason, drive: reason };
};

const hex = async (value: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const sandboxFor = (
  host: PiComputeHost,
  target: { sandboxId: string; size: InstanceSize; world: string; owner: string },
): SandboxHandle =>
  agentContainerHandle(host.env.Sandbox, {
    ...target,
    idleTimeoutMs: resolveSandboxIdleTimeoutMs(host.env),
  });

const piLog =
  (host: PiComputeHost) =>
  (_level: "info" | "error", event: string, fields: Record<string, unknown>) =>
    host.log(event, fields);

const publicOrigin = (host: PiComputeHost): string => {
  const origin = host.env.CLOUD_BUILDER_PUBLIC_URL?.replace(/\/+$/u, "");
  if (!origin) throw new Error("Cloud containers are not configured.");
  return origin;
};

const piWorldName = async (host: PiComputeHost, owner: PiComputeOwner): Promise<string> =>
  await conversationWorldName(host.env, owner.ownerId, owner.conversationId, worldName);

export const releasePiCompute = async (
  host: PiComputeHost,
  record: PiComputeRecord,
  options: {
    warm?: boolean;
    snapshot?: boolean;
    background?: AgentBackgroundWork;
    unsaved?: AttachedToolUnsaved;
    saved?: boolean;
  } = {},
) => {
  const world = await piWorldName(host, record.owner);
  const background =
    options.background && record.threadId
      ? {
          ownerId: record.owner.ownerId,
          ownerGeneration: record.owner.ownerGeneration,
          threadId: record.threadId,
          sandboxId: record.sandboxId,
          holder: record.sessionId,
          save: { worldName: world, view: turnSaveKey({ threadId: record.threadId }), turnId: record.turnId,
            attemptGeneration: record.attemptGeneration, conversationId: record.owner.conversationId },
          commands: options.background.commands,
          restartEventId: options.background.restartEventId,
          incarnation: options.background.incarnation,
          revision: options.background.revision,
        }
      : undefined;
  const unsaved =
    options.unsaved && record.threadId
      ? {
          ownerId: record.owner.ownerId,
          ownerGeneration: record.owner.ownerGeneration,
          threadId: record.threadId,
          sandboxId: record.sandboxId,
          holder: record.sessionId,
          worldName: world,
          view: turnSaveKey({ threadId: record.threadId }),
          turnId: record.turnId,
          attemptGeneration: record.attemptGeneration,
          conversationId: record.owner.conversationId,
          ...(options.unsaved.world ? { worldError: options.unsaved.world } : {}),
          ...(options.unsaved.drive ? { driveError: options.unsaved.drive } : {}),
        }
      : undefined;
  await releaseAgentContainer({
    env: host.env,
    ownerId: record.owner.ownerId,
    sandbox: sandboxFor(host, {
      sandboxId: record.sandboxId,
      size: record.size ?? "small",
      world,
      owner: record.owner.ownerId,
    }),
    sandboxId: record.sandboxId,
    sessionId: record.sessionId,
    daemonDirectory: record.daemonDirectory,
    release: {
      warm: options.warm === true,
      ...(options.snapshot === false ? { snapshot: false } : {}),
      ...(background ? { background } : {}),
      ...(unsaved ? { unsaved } : {}),
      ...(options.saved && !unsaved ? { saved: true } : {}),
    },
    holder: record.sessionId,
    log: piLog(host),
  });
  const brokerKey = turnBrokerStorageKey(record);
  const broker = await host.storage.get<TurnBrokerRecord>(brokerKey);
  if (broker) await host.storage.put(brokerKey, revokeTurnBrokerCredential(broker, Date.now())).catch(() => undefined);
};

const piAgentSandboxId = async (
  host: PiComputeHost,
  args: {
    owner: PiComputeOwner;
    threadId: string;
    attemptGeneration: number;
    size: InstanceSize;
    holder: string;
  },
): Promise<{ sandboxId: string; spare: boolean; slotAcquired?: boolean }> => {
  const { owner, threadId } = args;
  const slack = isSlackConversationId(owner.conversationId);
  const pinnedKey = piAgentThreadSandboxKey(threadId);
  const pinned = await host.storage.get<string>(pinnedKey);
  if (pinned) return { sandboxId: pinned, spare: false };
  const claimed = await host
    .claimAgentSpare?.(owner, threadId, { holder: args.holder, size: args.size, attempt: args.attemptGeneration })
    .catch(() => null);
  if (claimed) {
    await host.storage.put(pinnedKey, claimed.sandboxId);
    return { sandboxId: claimed.sandboxId, spare: true, slotAcquired: Boolean(claimed.slotAcquired) };
  }
  return {
    sandboxId: await agentSandboxId(
      owner.ownerId,
      `${slack ? "crew-world:" : ""}pi:${owner.conversationId}:${threadId}`,
    ),
    spare: false,
  };
};

const requireDriveView = async (
  host: PiComputeHost,
  session: ExecutionSession,
  args: { owner: PiComputeOwner; threadId: string; turnId: string; sandboxId: string },
): Promise<void> => {
  const probe = await session.exec(DRIVE_VIEW_MOUNTED_SCRIPT).catch(() => null);
  if (probe?.exitCode !== 1) return;
  const { owner, threadId, sandboxId } = args;
  const movedKey = `piThreadDriveMovedTo:${threadId}`;
  const pinnedKey = piAgentThreadSandboxKey(threadId);
  let next: string | null = null;
  if (!isSlackConversationId(owner.conversationId) && (await host.storage.get<string>(movedKey)) !== sandboxId) {
    const fresh = await agentSandboxId(owner.ownerId, `pi:${owner.conversationId}:${threadId}:after-drive:${crypto.randomUUID()}`);
    next = await host.storage.transaction(async (txn) => {
      const pinned = await txn.get<string>(pinnedKey);
      if (pinned !== undefined && pinned !== sandboxId) return null;
      await txn.put(pinnedKey, fresh);
      await txn.put(movedKey, fresh);
      return fresh;
    });
  }
  host.log("agent_drive_view_missing", {
    turnId: args.turnId,
    threadId,
    role: "pi",
    sandbox: sandboxId.slice(0, 16),
    next: next ? next.slice(0, 16) : null,
  });
  throw new Error(CLOUD_DRIVE_VIEW_MISSING_ERROR);
};

type PrefetchedSkills = {
  home: CloudHomeStore;
  loaded: Awaited<ReturnType<CloudHomeStore["loadSkillCatalog"]>>;
};

export type PiPrewarmedCompute = {
  ownerId: string;
  world: string;
  skills: PrefetchedSkills | null;
  createdAt: number;
};

const prefetchPiSkills = async (
  host: PiComputeHost,
  owner: PiComputeOwner,
): Promise<PrefetchedSkills | null> => {
  if (!host.env.AGENT_HOME) return null;
  const home = new CloudHomeStore(host.env.AGENT_HOME, {
    ownerId: owner.ownerId,
    ownerGeneration: owner.ownerGeneration,
    control: gateHomeControl(host.env.OWNER_GATES, owner.ownerId),
  });
  const loaded = await home.loadSkillCatalog("general");
  return { home, loaded };
};

export const prewarmPiCompute = async (
  host: PiComputeHost,
  owner: PiComputeOwner,
): Promise<PiPrewarmedCompute> => {
  const [world, skills] = await Promise.all([
    piWorldName(host, owner),
    prefetchPiSkills(host, owner).catch(() => null),
  ]);
  return {
    ownerId: owner.ownerId,
    world,
    skills,
    createdAt: Date.now(),
  };
};

const materializePiSkills = async (
  host: PiComputeHost,
  owner: PiComputeOwner,
  session: ExecutionSession,
  assertActive: () => void,
  prefetchedSkills?: Promise<PrefetchedSkills | null>,
): Promise<void> => {
  if (!host.env.AGENT_HOME) return;
  const resolved = (await prefetchedSkills?.catch(() => null)) ?? (await prefetchPiSkills(host, owner));
  if (!resolved) return;
  const { home, loaded } = resolved;
  const snapshot = isSlackConversationId(owner.conversationId) ? slackSkillCatalog(loaded) : loaded;
  const digest = skillsCatalogDigest(snapshot);
  const stage = async () => {
    assertActive();
    const materialized = await materializeCloudSkillSnapshot({ home, snapshot, session, assertActive });
    assertActive();
    return materialized;
  };
  if (session.sessionHints?.skillsDigest === digest) {
    const mirrored = await mirrorCloudSkillsIntoHome({
      session,
      catalog: await materializedCloudSkillCatalogFor(snapshot),
    }).then(
      () => true,
      () => false,
    );
    if (mirrored) return;
  }
  await mirrorCloudSkillsIntoHome({ session, catalog: await stage() });
  await session.markSkillsMaterialized?.(digest).catch(() => undefined);
};

export const openPiComputeLease = async (
  host: PiComputeHost,
  args: {
    owner: PiComputeOwner;
    agentConversationId: number;
    threadId: string;
    turnId: string;
    prewarmed?: Promise<PiPrewarmedCompute | null>;
  },
): Promise<PiComputeLease> => {
  const { owner, agentConversationId, threadId, turnId } = args;
  const prewarmedPromise = args.prewarmed?.catch(() => null);
  const skillCatalogPromise: Promise<PrefetchedSkills | null> = prewarmedPromise
    ? prewarmedPromise.then((warm) =>
        warm && warm.ownerId === owner.ownerId && warm.skills
          ? warm.skills
          : prefetchPiSkills(host, owner).catch(() => null),
      )
    : prefetchPiSkills(host, owner).catch(() => null);
  const worldPromise = prewarmedPromise
    ? prewarmedPromise.then((warm) =>
        warm && warm.ownerId === owner.ownerId ? warm.world : piWorldName(host, owner),
      )
    : piWorldName(host, owner);

  const attemptGeneration = ((await host.storage.get<number>(generationKey(agentConversationId))) ?? 0) + 1;
  const identity = { turnId, attemptGeneration };
  const sizeKeys = piAgentContainerSizeKeys(threadId);
  const [, hash, size] = await Promise.all([
    host.storage.put(generationKey(agentConversationId), attemptGeneration),
    hex(`${turnId}:${attemptGeneration}`).then((v) => v.slice(0, 32)),
    agentContainerSize(host.storage, sizeKeys, defaultStandardInstanceSize(host.env)),
  ]);
  const sessionId = `pi-agent-${hash}`;
  const leaseOpened = Date.now();
  const [container, world] = await Promise.all([
    piAgentSandboxId(host, {
      owner,
      threadId,
      attemptGeneration,
      size,
      holder: sessionId,
    }),
    worldPromise,
  ]);
  const record: PiComputeRecord = {
    version: 1,
    owner,
    turnId,
    attemptGeneration,
    size,
    threadId,
    sandboxId: container.sandboxId,
    sessionId,
    daemonDirectory: attachedToolPathsForDirectory(`/workspace/attached/pi-${hash}-${attemptGeneration}`).directory,
  };
  await host.storage.put(piComputeKey(agentConversationId), record);
  let released!: () => void;
  const held = new Promise<void>((resolve) => {
    released = resolve;
  });
  const execution = startTurnExecution({ work: async () => await held });
  const context = {
    cancellation: execution.cancellation,
    signal: execution.signal,
    assertActive: () => {
      execution.signal.throwIfAborted();
      if (execution.cancellation.aborted) throw new Error("This agent's workspace was released.");
    },
  };
  const expiresAt = Date.now() + CREDENTIAL_TTL_MS;
  let sandbox: SandboxHandle | undefined;
  let releaseWarm = false;
  let releaseBackground: AgentBackgroundWork | undefined;
  let unsettled = false;
  let unsaved: AttachedToolUnsaved | undefined;
  let saved = false;
  let workspaceEnv: Record<string, string> = {};
  let environmentNotice: string | undefined;

  const attachWorld = async (target: { sandboxId: string; sessionId: string }) => {
    const started = Date.now();
    const slotStarted = performance.now();
    if (!container.slotAcquired) {
      await acquireAgentContainerSlot(host.env, owner.ownerId, target.sandboxId, target.sessionId);
      if (!container.spare) host.afterContainerSlotAcquired?.(owner, threadId);
    }
    const slotMs = Math.round(performance.now() - slotStarted);
    const egress = isSlackConversationId(owner.conversationId) && slackEnvironmentsEnabled(host.env)
      ? await egressForConversation(host.env as Cloudflare.Env, owner.conversationId)
      : undefined;
    const options = {
      id: target.sessionId,
      saveTarget: { turnId, attemptGeneration, view: turnSaveKey({ threadId }) },
      cwd: "/opt/stella",
      commandTimeoutMs: COMMAND_TIMEOUT_MS,
      env: executorSessionEnvironment(),
    };
    const openSessionStarted = performance.now();
    const session: ExecutionSession = await retryAfterDeploy(async () => {
      context.assertActive();
      sandbox = sandboxFor(host, { sandboxId: target.sandboxId, size, world, owner: owner.ownerId });
      if (egress !== undefined) {
        const { restarted } = await sandbox.setEgress(egress);
        if (restarted) host.log("slack_container_restarted_for_network", { threadId, network: egress?.internet ? "full" : "restricted" });
      }
      return await openAgentSession(sandbox, options);
    });
    const openSessionMs = Math.round(performance.now() - openSessionStarted);
    context.assertActive();
    await requireDriveView(host, session, { owner, threadId, turnId, sandboxId: target.sandboxId });
    const coldContainerStartMs = Date.now() - started;
    const restoring = Date.now();
    const normalizeMs = 0;
    const materializeStarted = performance.now();
    let materializeDetail: Record<string, number> = {};
    if (!session.sessionHints?.worldMaterialized) {
      const materialized = await materializeAgentWorld(session, {
        secret: builderServiceSecret(host.env),
        origin: publicOrigin(host),
        worldRoot: WORLD_ROOT,
        worldName: world,
        turnId,
        attemptGeneration,
        ttlMs: CREDENTIAL_TTL_MS,
        timeoutMs: COMMAND_TIMEOUT_MS,
        view: turnSaveKey({ threadId }),
        background: true,
      });
      if (!materialized.ok) {
        host.log("pi_agent_world_materialize_failed", {
          threadId,
          turnId,
          exitCode: materialized.result.exitCode,
          stderr: materialized.result.stderr.trim().slice(-1500),
          stdout: materialized.result.stdout.trim().slice(-500),
        });
        throw new Error(materialized.message);
      }
      await session.markWorldMaterialized?.(world);
      materializeDetail = materialized.timing;
    }
    const materializeMs = Math.round(performance.now() - materializeStarted);
    const repoDir = await prepareSlackRepo(host.env, session, owner.conversationId, publicOrigin(host), host.log, expiresAt);
    await prepareSlackPreviews(host.env, session, owner.conversationId, publicOrigin(host), host.log);
    if (isSlackConversationId(owner.conversationId) && slackEnvironmentsEnabled(host.env)) {
      const prepared = await prepareSlackEnvironment(
        host.env as Cloudflare.Env,
        session,
        owner.conversationId,
        repoDir ?? WORLD_ROOT,
        host.log,
      );
      workspaceEnv = prepared?.env ?? {};
      environmentNotice = prepared?.notice;
    }
    context.assertActive();
    const skillsStarted = performance.now();
    await materializePiSkills(host, owner, session, context.assertActive, skillCatalogPromise).catch((error: unknown) => {
      if (context.signal.aborted || context.cancellation.aborted) throw error;
      host.log("pi_agent_skills_failed", {
        threadId,
        turnId,
        message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
      });
    });
    const skillsMs = Math.round(performance.now() - skillsStarted);
    context.assertActive();
    host.log("pi_agent_world_attached", {
      conversationId: owner.conversationId,
      threadId,
      turnId,
      attemptGeneration,
      sandbox: target.sandboxId.slice(0, 16),
      instanceSize: size,
      slotMs,
      openSessionMs,
      normalizeMs,
      materializeMs,
      skillsMs,
      ...materializeDetail,
      containerWaitMs: coldContainerStartMs,
      ...(container.spare ? { spare: true } : {}),
      ms: Date.now() - started,
    });
    return { session, coldContainerStartMs, restoreMs: Date.now() - restoring };
  };

  const prepareBrokerHandoff = async () => {
    const brokerIdentity = {
      sessionId: piBrokerSessionId(owner.conversationId),
      ownerId: owner.ownerId,
      ownerGeneration: owner.ownerGeneration,
      turnId,
      attemptGeneration,
    };
    const origin = publicOrigin(host);
    const [issued, capability] = await Promise.all([
      issueTurnBrokerCredential({
        identity: brokerIdentity,
        endpoint: `${origin}/sessions/${encodeURIComponent(brokerIdentity.sessionId)}/turn-broker`,
        now: Date.now(),
        ttlMs: Math.max(1, expiresAt - Date.now()),
      }),
      issueWorldCapability({
        secret: builderServiceSecret(host.env),
        worldName: world,
        turnId,
        attemptGeneration,
        now: Date.now(),
        ttlMs: Math.max(1, expiresAt - Date.now()),
        view: turnSaveKey({ threadId }),
      }),
    ]);
    await host.storage.put(turnBrokerStorageKey(brokerIdentity), issued.record);
    const codeWake = {
      url: `${origin}${CODE_WAKE_PATH}`,
      capability: await issueCodeWakeCapability({
        secret: builderServiceSecret(host.env),
        ownerId: owner.ownerId,
        ownerGeneration: owner.ownerGeneration,
        threadId,
        sandboxId: record.sandboxId,
        now: Date.now(),
      }),
    };
    const credentialsPath = turnBrokerCredentialsPath("/workspace");
    return {
      handoff: {
        turnId,
        attemptGeneration,
        threadId,
        turnBroker: { credentialsPath },
        world: {
          origin,
          name: world,
          capability,
        },
        conversationId: owner.conversationId,
        codeWake,
      },
      credentialsFile: {
        path: credentialsPath,
        content: JSON.stringify(issued.handoff),
      },
    };
  };

  const { createAgentSandboxAttachment } = await import("./agent-sandbox-attachment.js");
  const attachment = createAgentSandboxAttachment({
    context,
    images: host.images,
    storeDetails: host.storeDetails,
    attachWorld,
    prepareBrokerHandoff,
    startDaemon: async (command, options) => {
      if (!sandbox) throw new Error("The agent's container has not been attached.");
      return await sandbox.startProcess(command, {
        cwd: options.cwd,
        env: { ...workspaceEnv, ...executorSessionEnvironment() },
        processId: options.processId,
      });
    },
    release: async () => {
      await releasePiCompute(
        host,
        record,
        unsettled
          ? { warm: false, snapshot: false }
          : {
              warm: releaseWarm,
              ...(releaseBackground ? { background: releaseBackground } : {}),
              ...(unsaved ? { unsaved } : {}),
              ...(saved ? { saved: true } : {}),
            },
      );
      if (unsaved && !unsettled) await host.storage.delete(piUnsavedKey(record));
    },
    destroy: async (target) => {
      await releaseAgentContainerSlot(host.env, owner.ownerId, target.sandboxId);
      await sandboxFor(host, { sandboxId: target.sandboxId, size, world, owner: owner.ownerId })
        .destroy()
        .catch(() => undefined);
    },
    emitEvent: (kind, payload) => host.log("pi_agent_compute_event", { threadId, kind, payload }),
  });
  const target = {
    sandboxId: record.sandboxId,
    instanceSize: size,
    sessionId: record.sessionId,
    daemonDirectory: record.daemonDirectory,
  } as const;

  let bootNotice: string | undefined;
  const ready = (async () => {
    const booted = await attachment.boot(target);
    host.log("pi_agent_workspace_ready", {
      conversationId: owner.conversationId,
      threadId,
      turnId,
      attemptGeneration,
      sandbox: record.sandboxId.slice(0, 16),
      containerWaitMs: booted.coldStartMs,
      restoreMs: booted.restoreMs,
      dirMs: booted.dirMs ?? 0,
      brokerMs: booted.brokerMs ?? 0,
      inputMs: booted.inputMs ?? 0,
      daemonStartMs: booted.daemonStartMs ?? 0,
      daemonWaitMs: booted.daemonWaitMs ?? 0,
      daemonWaitAttempts: booted.daemonWaitAttempts ?? 0,
      httpBridge: Boolean(booted.httpBridge),
      bootReportMs: 0,
      ...(container.spare ? { spare: true } : {}),
      readyAt: Date.now(),
      readyMs: Date.now() - leaseOpened,
    });
    if (environmentNotice) bootNotice = environmentNotice;
  })();
  ready.catch(() => undefined);
  let quiesced:
    | Promise<{
        deliveredFiles: readonly string[];
        settled: boolean;
        background?: AgentBackgroundWork;
        unsaved?: AttachedToolUnsaved;
      }>
    | undefined;
  let releasing: Promise<void> | undefined;

  const failure = (message: string): SerializedAgentToolResult => ({
    outcome: { kind: "error", message },
    details: null,
    authorizedImages: [],
  });

  return {
    record,
    ready,
    expiresAt,
    get stale() { return attachment.stale; },
    get lost() { return attachment.lost; },
    async call({ toolCallId, toolName, params, resume }) {
      if (!isAttachedToolName(toolName)) return failure(`${toolName} is not a tool the workspace can run.`);
      await ready;
      context.assertActive();
      const request = {
        version: ATTACHED_TOOL_PROTOCOL_VERSION,
        ...identity,
        toolCallId,
        fingerprint: await attachedToolFingerprint({ toolName, params }),
        toolName,
        params,
        ...(resume ? { resume: true as const } : {}),
      } as const;
      let response = await attachment.callTool({ sandboxId: record.sandboxId, request });
      if (response === "not_dispatched") return response;
      const joinUntil = Date.now() + PENDING_JOIN_MS;
      const join = { ...request, resume: true as const };
      let joined = false;
      while (response.status === "pending") {
        joined = true;
        if (Date.now() >= joinUntil) {
          return failure(
            "That call is still running in the workspace from an earlier delivery and its result did not arrive in time. It was not run again; check its effects before repeating it.",
          );
        }
        await context.cancellation.sleep(PENDING_POLL_MS);
        context.assertActive();
        response = await attachment.callTool({ sandboxId: record.sandboxId, request: join });
        if (response === "not_dispatched") {
          return failure("The workspace stopped answering after accepting that call. It was not run again; check its effects before repeating it.");
        }
      }
      if (response.status !== "completed") {
        return failure(
          joined
            ? `That call was running in the workspace but its result could not be read back (${response.error}). It was not run again; check its effects before repeating it.`
            : response.error,
        );
      }
      const result = response.result;
      if (!bootNotice || result.outcome.kind !== "ok" || isAttachedCardToolName(toolName)) return result;
      const notice = bootNotice;
      bootNotice = undefined;
      return { ...result, outcome: { kind: "ok", text: `${result.outcome.text}\n\n${notice}` } };
    },
    quiesce: (linkedPaths) =>
      (quiesced ??= (async () => {
        const ask = async (): Promise<AttachedToolControlResponse> =>
          await attachment
            .control({
              sandboxId: record.sandboxId,
              control: "quiesce",
              linkedPaths: linkedPaths.slice(0, ATTACHED_TOOL_MAX_LINKED_PATHS),
              ...identity,
            })
            .catch((error: unknown) => ({
              version: ATTACHED_TOOL_PROTOCOL_VERSION,
              ...(attachment.stale ? { status: "unsettled" as const, running: 1 } : { status: "failed" as const }),
              error: error instanceof Error ? error.message : String(error),
            }));
        let response = await ask();
        const first = unsavedOf(response);
        if (first) await host.storage.put(piUnsavedKey(record), { record, unsaved: first } satisfies PiUnsavedRecord);
        for (const wait of SAVE_RETRY_WAITS_MS) {
          const failed = unsavedOf(response);
          if (!failed) break;
          host.log("pi_agent_save_retrying", { threadId, turnId, attemptGeneration, waitMs: wait, ...failed });
          const waited = await context.cancellation.sleep(wait).then(
            () => true,
            () => false,
          );
          if (!waited) break;
          response = await ask();
        }
        if (response.status === "unsettled") unsettled = true;
        unsaved = unsavedOf(response);
        saved = response.status === "quiesced" && !unsaved;
        if (first && unsaved) await host.storage.put(piUnsavedKey(record), { record, unsaved } satisfies PiUnsavedRecord);
        else if (first) await host.storage.delete(piUnsavedKey(record));
        return {
          deliveredFiles: response.status === "quiesced" ? response.deliveredFiles : [],
          settled: response.status !== "unsettled",
          ...(response.status === "quiesced" && response.background ? { background: response.background } : {}),
          ...(unsaved ? { unsaved } : {}),
        };
      })()),
    codeWakers: async () => {
      if (!(await ready.then(() => true, () => false))) return undefined;
      const response = await attachment
        .control({ sandboxId: record.sandboxId, control: "code_status", ...identity })
        .catch(() => undefined);
      return response?.status === "code_status" ? response.wakers : undefined;
    },
    probePressure: async () => {
      if (!sandbox) return undefined;
      return await probeAgentContainerPressure({
        sandbox,
        size,
        storage: host.storage,
        keys: sizeKeys,
        log: piLog(host),
        fields: { threadId, turnId, attemptGeneration },
      }).catch(() => undefined);
    },
    release: (options) => {
      if (releasing === undefined) {
        releaseWarm = options?.warm === true;
        releaseBackground = options?.background;
      }
      return (releasing ??= attachment.release(target));
    },
    abort: (reason) => {
      void execution.interrupt(reason).catch(() => undefined);
      released();
    },
  };
};

export const forgetPiCompute = async (host: PiComputeHost, recordKey: string, record: PiComputeRecord) => {
  const current = await host.storage.get<PiComputeRecord>(recordKey);
  const same = current?.turnId === record.turnId && current.attemptGeneration === record.attemptGeneration;
  await host.storage.delete(same ? [recordKey, turnBrokerStorageKey(record)] : [turnBrokerStorageKey(record)]);
};
