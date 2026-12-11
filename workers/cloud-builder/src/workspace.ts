import { ORCHESTRATOR_SAVE_KEY, taskSaveKey } from "@stella/contracts/cloud-tool-home";
import { sha256Hex } from "./hash.js";
import { sandboxLifecycleId } from "./sandbox-lifecycle.js";

export const WORLD_ROOT = "/workspace/world";

export const TOOL_UID = 42424;

export const AS_TOOL_USER = `/usr/bin/setpriv --reuid=${TOOL_UID} --regid=${TOOL_UID} --clear-groups --no-new-privs --bounding-set=-all --inh-caps=-all --ambient-caps=-all --`;

export const IN_TOOL_TREE = `/usr/bin/env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/workspace/.stella-tool-home LANG=C.UTF-8 ${AS_TOOL_USER}`;

export const APP_BUILD_ROOT = "/workspace/app";

const OWNER_IDENTITY_CACHE_LIMIT = 256;
const ownerIdentityCache = new Map<
  string,
  { checkpointKey: string; worldName: string }
>();

const resolveOwnerIdentity = async (
  ownerId: string,
): Promise<{ checkpointKey: string; worldName: string }> => {
  const cached = ownerIdentityCache.get(ownerId);
  if (cached) return cached;
  const ownerHash = await sha256Hex(ownerId);
  const key = `ws:${ownerHash}`;
  const identity = {
    checkpointKey: key,
    worldName: `${ownerHash}:${await sha256Hex(key)}`,
  };
  if (ownerIdentityCache.size >= OWNER_IDENTITY_CACHE_LIMIT) {
    const oldest = ownerIdentityCache.keys().next().value;
    if (oldest !== undefined) ownerIdentityCache.delete(oldest);
  }
  ownerIdentityCache.set(ownerId, identity);
  return identity;
};

export const checkpointKey = async (ownerId: string): Promise<string> =>
  (await resolveOwnerIdentity(ownerId)).checkpointKey;

export const worldName = async (ownerId: string): Promise<string> =>
  (await resolveOwnerIdentity(ownerId)).worldName;

export const agentSandboxId = async (
  ownerId: string,
  threadId: string,
): Promise<string> =>
  await sandboxLifecycleId("agent", {
    ownerId,
    workspaceKey: await checkpointKey(ownerId),
    threadId,
  });

export const worldSandboxId = async (ownerId: string): Promise<string> =>
  await sandboxLifecycleId("world", {
    ownerId,
    workspaceKey: await checkpointKey(ownerId),
  });

export const agentTurnSessionId = (turnId: string): string =>
  `agent-run-${turnId}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 56);

export const checkpointBackupName = (key: string): string =>
  `stella-${key.slice(3, 27)}`;

/**
 * The save a turn's container syncs beside Stella's core: an agent thread's own, or the one the orchestrator's
 * container keeps for itself.
 */
export const turnSaveKey = (turn: { agentRole?: string; threadId?: string }): string =>
  turn.agentRole === "orchestrator" || !turn.threadId || turn.threadId.startsWith("orch:")
    ? ORCHESTRATOR_SAVE_KEY
    : taskSaveKey(turn.threadId);
