import { CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE } from "@stella/contracts/backend/billing";
import { attachedToolPathsForDirectory } from "@stella/executor-cloud/attached-tool-protocol";
import {
  withInfrastructureDeadline,
} from "./build-session/shared/keys.js";
import {
  describeInstanceSize,
  INSTANCE_TIERS,
  isInstanceSize,
  largerSize,
  sizeAfterOutOfDisk,
  sizeAfterOutOfMemory,
  type InstanceSize,
} from "./instance-size.js";
import { ownerGateStub } from "./rpc-release.js";
import {
  sandboxClient,
  type ExecResult,
  type ExecutionSession,
  type SandboxHandle,
  type SandboxNormalizeWorkspace,
} from "./sandbox-client.js";
import type { AgentSpareClaim } from "./owner-gate/types.js";
import type { Sandbox, SandboxReleaseOptions } from "./sandbox-container.js";
import { sandboxLifecycleFailureFields } from "./sandbox-lifecycle.js";
import { issueWorldCapability } from "./world-capability.js";
import {
  worldMaterializationCommand,
  materializeTiming,
  worldMaterializationFailure,
} from "./world-materialization.js";

type Log = (level: "info" | "error", event: string, fields: Record<string, unknown>) => void;

export type AgentContainerTarget = {
  sandboxId: string;
  size: InstanceSize;
  world?: string;
  owner?: string;
  idleTimeoutMs?: number;
};

export const agentContainerHandle = (
  namespace: DurableObjectNamespace<Sandbox> | undefined,
  target: AgentContainerTarget,
): SandboxHandle => {
  if (!namespace) throw new Error("Cloud containers are not configured.");
  return sandboxClient(namespace, target.sandboxId, {
    size: target.size,
    minimumSize: target.size,
    workload: "world",
    ...(target.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: target.idleTimeoutMs }),
    ...(target.world ? { world: target.world } : {}),
    ...(target.owner ? { owner: target.owner } : {}),
  });
};

export type AgentContainerState = "running" | "stopped" | "unknown";

// Any container RPC starts the container.
export const agentContainerState = async (sandbox: SandboxHandle, log?: Log): Promise<AgentContainerState> => {
  try {
    const state = await withInfrastructureDeadline(sandbox.getState(), 10_000, "Sandbox state read did not settle.");
    return state.status === "running" ? "running" : "stopped";
  } catch (error) {
    log?.("error", "sandbox_state_read_failed", { ...sandboxLifecycleFailureFields(error) });
    return "unknown";
  }
};

export const agentContainerRunning = async (sandbox: SandboxHandle, log?: Log): Promise<boolean> =>
  (await agentContainerState(sandbox, log)) === "running";

export class AgentContainerRefusedError extends Error {
  constructor() {
    super(CLOUD_SANDBOX_SUBSCRIPTION_REQUIRED_MESSAGE);
    this.name = "AgentContainerRefusedError";
  }
}

type GateEnv = Pick<Cloudflare.Env, "OWNER_GATES">;

export const acquireAgentContainerSlot = async (
  env: GateEnv,
  ownerId: string,
  sandboxId: string,
  holder?: string,
): Promise<{ running: number }> => {
  const slot = await ownerGateStub(env.OWNER_GATES, ownerId).acquireAgentContainer({ sandboxId, ...(holder ? { holder } : {}) });
  if (!slot.ok) throw new AgentContainerRefusedError();
  return { running: slot.running };
};

/** Gives back a container's hold; with `holder`, only if that attempt still holds it (see `acquireAgentContainerSlot`). */
export const releaseAgentContainerSlot = async (
  env: GateEnv,
  ownerId: string,
  sandboxId: string,
  holder?: string,
): Promise<void> => {
  await ownerGateStub(env.OWNER_GATES, ownerId)
    .releaseAgentContainer({ sandboxId, ...(holder ? { holder } : {}) })
    .catch(() => undefined);
};

const AGENT_SPARE_RETURN_ATTEMPTS = 4;
const AGENT_SPARE_RETURN_RETRY_MS = 1_000;

/**
 * Hands an unused claimed spare back to the owner gate, which keeps it as the owner's spare or stops it when a newer
 * one took its place. Only the gate's answer can stop it: a return whose answer was lost may already have made it the
 * owner's spare, which another thread can be running in, so the return is retried and an unanswered one leaves the
 * container to sleep on its idle timeout.
 */
export const returnAgentSpare = async (env: GateEnv, ownerId: string, spare: AgentSpareClaim): Promise<void> => {
  const sandbox = spare.sandboxId.slice(0, 16);
  for (let attempt = 1; attempt <= AGENT_SPARE_RETURN_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await scheduler.wait(AGENT_SPARE_RETURN_RETRY_MS * 2 ** (attempt - 2));
    const answered = await ownerGateStub(env.OWNER_GATES, ownerId)
      .returnSpare(spare)
      .then(() => true)
      .catch((error: unknown) => {
        console.error(
          JSON.stringify({
            service: "stella-v2-cloud-builder",
            event: "agent_spare_return_failed",
            timestamp: new Date().toISOString(),
            sandbox,
            attempt,
            message: error instanceof Error ? error.message : String(error),
          }),
        );
        return false;
      });
    if (answered) return;
  }
};

export const openAgentSession = async (
  sandbox: SandboxHandle,
  options: {
    id: string;
    cwd: string;
    commandTimeoutMs: number;
    env: Record<string, string>;
    normalize?: SandboxNormalizeWorkspace;
  },
): Promise<ExecutionSession> =>
  await sandbox.createSession(options).catch(async (error: unknown) => {
    if (!/already exists/iu.test(error instanceof Error ? error.message : String(error))) throw error;
    await sandbox.deleteSession(options.id).catch(() => undefined);
    return await sandbox.createSession(options);
  });

export const materializeAgentWorld = async (
  session: ExecutionSession,
  args: {
    secret: string;
    origin: string;
    worldRoot: string;
    worldName: string;
    turnId: string;
    attemptGeneration: number;
    ttlMs: number;
    timeoutMs: number;
    view?: string;
    /** Large files arrive in the background (see worldMaterializationCommand); needs a capability that outlives them. */
    background?: boolean;
  },
): Promise<{ ok: true; timing: Record<string, number> } | { ok: false; message: string; result: ExecResult }> => {
  const capability = await issueWorldCapability({
    secret: args.secret,
    worldName: args.worldName,
    turnId: args.turnId,
    attemptGeneration: args.attemptGeneration,
    now: Date.now(),
    ttlMs: args.ttlMs,
    ...(args.view !== undefined ? { view: args.view } : {}),
  });
  const exportUrl = new URL(`${args.origin.replace(/\/+$/u, "")}/internal/worlds/${args.worldName}/export`);
  const result = await session.exec(
    worldMaterializationCommand({
      worldRoot: args.worldRoot,
      exportUrl: exportUrl.toString(),
      capability,
      ...(args.view !== undefined ? { view: args.view } : {}),
      ...(args.background ? { background: true } : {}),
    }),
    { timeout: args.timeoutMs },
  );
  if (!result.success) return { ok: false, message: worldMaterializationFailure(result), result };
  return { ok: true, timing: { ...materializeTiming(result.stdout), ...fetchTiming(result.stdout) } };
};

/** The fetcher's line: how many large files came after the archive, their bytes and time. */
const fetchTiming = (stdout: string): Record<string, number> => {
  const line = stdout.split("\n").find((candidate) => candidate.startsWith("stella-fetch ")) ?? "";
  const fields = Object.fromEntries([...line.matchAll(/(\w+)=(\d+)/gu)].map((match) => [match[1]!, Number(match[2])]));
  if (!line) return {};
  // In the background (`background=1`) the time is only putting the files in place; the download runs on.
  return fields.background
    ? { deferredFiles: fields.files ?? 0, deferredBytes: fields.bytes ?? 0, deferredPrepareMs: fields.prepareMs ?? 0, deferredBackground: 1 }
    : { deferredFiles: fields.files ?? 0, deferredBytes: fields.bytes ?? 0, deferredMs: fields.ms ?? 0 };
};

export type AgentContainerSizeKeys = { size: string; oomBaseline: string; legacyLarge?: string };

/** The container a pi agent thread keeps across its runs when it started in the owner's spare. */
export const piAgentThreadSandboxKey = (threadId: string): string => `piThreadSandbox:${threadId}`;

export const piAgentContainerSizeKeys = (threadId: string): AgentContainerSizeKeys => ({
  size: `piContainerSize:${threadId}`,
  oomBaseline: `piContainerOomBaseline:${threadId}`,
});

export const agentContainerSize = async (
  storage: Pick<DurableObjectStorage, "get">,
  keys: AgentContainerSizeKeys,
  initial: InstanceSize,
): Promise<InstanceSize> => {
  const [floor, legacyLarge] = await Promise.all([
    storage.get<InstanceSize>(keys.size),
    keys.legacyLarge ? storage.get<boolean>(keys.legacyLarge) : Promise.resolve(undefined),
  ]);
  let size = initial;
  if (isInstanceSize(floor)) size = largerSize(size, floor);
  if (legacyLarge === true) size = "large";
  return size;
};

export const raiseAgentContainerSize = async (
  storage: Pick<DurableObjectStorage, "get" | "put">,
  keys: AgentContainerSizeKeys,
  size: InstanceSize,
): Promise<void> => {
  const stored = await storage.get<InstanceSize>(keys.size);
  const next = isInstanceSize(stored) ? largerSize(stored, size) : size;
  if (next !== stored && next !== "small") await storage.put(keys.size, next);
};

const DISK_EXHAUSTED_BYTES = 1_500 * 1000 ** 2;

const CONTAINER_PRESSURE_PROBE = `boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)
oom=$(awk '$1 == "oom_kill" { print $2 }' /proc/vmstat 2>/dev/null)
set -- $( (df -B1 --output=avail,size /workspace 2>/dev/null || df -B1 --output=avail,size /) | tail -1)
printf '%s %s %s %s\n' "\${boot:-unknown}" "\${oom:-0}" "\${1:-0}" "\${2:-0}"`;

type ContainerOomBaseline = { bootId: string; oomKills: number };

export type AgentContainerPressure = { note: string; resizedTo?: InstanceSize };

export const probeAgentContainerPressure = async (args: {
  sandbox: SandboxHandle;
  size: InstanceSize;
  storage: Pick<DurableObjectStorage, "get" | "put">;
  keys: AgentContainerSizeKeys;
  log: Log;
  fields: Record<string, unknown>;
}): Promise<AgentContainerPressure | undefined> => {
  const { sandbox, size, storage, keys } = args;
  if (!(await agentContainerRunning(sandbox, args.log))) return undefined;
  const [probe, baseline] = await Promise.all([
    withInfrastructureDeadline(
      sandbox.exec(CONTAINER_PRESSURE_PROBE),
      10_000,
      "Container pressure probe did not settle.",
    ),
    storage.get<ContainerOomBaseline>(keys.oomBaseline),
  ]);
  if (!probe.success) return undefined;
  const [bootId = "", oomRaw, availRaw, totalRaw] = probe.stdout.trim().split(/\s+/u);
  const oomKills = Number(oomRaw);
  const availBytes = Number(availRaw);
  const totalBytes = Number(totalRaw);
  if (!Number.isSafeInteger(oomKills) || !Number.isFinite(availBytes)) return undefined;
  const outOfMemory = oomKills > (baseline?.bootId === bootId ? baseline.oomKills : 0);
  if (baseline?.bootId !== bootId || baseline.oomKills !== oomKills) {
    await storage.put(keys.oomBaseline, { bootId, oomKills } satisfies ContainerOomBaseline);
  }
  const outOfDisk = totalBytes > 0 && availBytes < DISK_EXHAUSTED_BYTES;
  args.log("info", "agent_container_pressure", {
    ...args.fields,
    instanceType: INSTANCE_TIERS[size].instanceType,
    oomKills,
    availBytes,
    totalBytes,
    outOfMemory,
    outOfDisk,
  });
  if (!outOfMemory && !outOfDisk) return undefined;
  const ran = outOfMemory && outOfDisk ? "memory and disk" : outOfMemory ? "memory" : "disk";
  const next = outOfMemory ? sizeAfterOutOfMemory(size) : sizeAfterOutOfDisk(size);
  if (next) await raiseAgentContainerSize(storage, keys, next);
  const what = `[Workspace: this agent's cloud container (${describeInstanceSize(size)}) ran out of ${ran} during this run, so a command in it was killed or failed.`;
  return next
    ? {
        resizedTo: next,
        note: `${what} Its next run gets a larger one (${describeInstanceSize(next)}); message it to continue.]`,
      }
    : { note: `${what} No cloud container has more ${outOfMemory ? "memory" : "disk"}.]` };
};

export const releaseAgentContainer = async (args: {
  env: GateEnv;
  ownerId?: string;
  sandbox: SandboxHandle;
  sandboxId: string;
  sessionId: string;
  daemonDirectory: string;
  release: SandboxReleaseOptions;
  /** The attempt whose hold this gives back (as it acquired it); a later attempt's hold on the same sandbox stays. */
  holder?: string;
  log?: Log;
}): Promise<void> => {
  const { sandbox } = args;
  const paths = attachedToolPathsForDirectory(args.daemonDirectory);
  const daemonProcessId = `attached-daemon-${args.sessionId}`.slice(0, 64);
  const teardown = sandbox.stopDaemonIfRunning
    ? withInfrastructureDeadline(
        sandbox.stopDaemonIfRunning({
          daemonPidPath: paths.daemonPid,
          daemonDirectory: args.daemonDirectory,
          daemonProcessId,
          timeoutMs: 10_000,
        }),
        10_000,
        "Attached daemon teardown did not settle.",
      ).catch(() => undefined)
    : agentContainerRunning(sandbox, args.log).then((running) =>
        running
          ? withInfrastructureDeadline(
              sandbox.killProcess(daemonProcessId, "SIGKILL"),
              10_000,
              "Attached daemon teardown did not settle.",
            ).catch(() => undefined)
          : undefined,
      );
  await Promise.all([
    // Background work that holds the container keeps its slot (the hold gives it back when it ends).
    args.ownerId && !args.release.background
      ? releaseAgentContainerSlot(args.env, args.ownerId, args.sandboxId, args.holder)
      : Promise.resolve(),
    teardown,
  ]);
  await sandbox.release({ ...args.release, sessionId: args.sessionId }).catch(() => undefined);
};
