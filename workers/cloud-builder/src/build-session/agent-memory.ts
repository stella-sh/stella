import { runMemoryRequest } from "@stella/node-shared/memory/memory-client.js";
import { AgentHome } from "../agent-home.js";
import { gateHomeControl } from "../cloud-home-store.js";
import { ownerGateStub } from "../rpc-release.js";
import { createWorldMemory, ownerMemoryWorld } from "../world-memory.js";
import type { TurnRequest } from "./shared/types.js";

const reply = (body: { ok: true; result: unknown } | { ok: false; error: string }) =>
  Response.json(body, { headers: { "cache-control": "no-store" } });

// Use the account's canonical files, not the sandbox's lagging projection. No
// privileged local file access, and a workspace pull cannot race our CAS.
export const serveAgentMemoryRequest = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES" | "WORLDS"> & Partial<Pick<Cloudflare.Env, "AGENT_HOME">>,
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "threadId" | "agentRole">,
  args: unknown,
): Promise<Response> => {
  if (!turn.threadId || turn.agentRole === "orchestrator") {
    return reply({ ok: false, error: "Only tasks use this memory endpoint." });
  }
  const { ownerId, ownerGeneration } = turn;
  const home = new AgentHome(env.AGENT_HOME, ownerId, {
    ownerGeneration,
    control: gateHomeControl(env.OWNER_GATES, ownerId),
  });
  const fence = home.memoryEpochFence();
  if (!fence) return reply({ ok: false, error: "Memory is unavailable." });
  try {
    // Gate reads and listings too. Writes check the epoch again at commit.
    const epoch = await fence();
    const memory = createWorldMemory(
      () => ownerMemoryWorld(env.WORLDS, ownerId),
      fence,
      epoch,
      () => ownerGateStub(env.OWNER_GATES, ownerId).markWorldMemoryWritten().catch(() => undefined),
      "worker",
    );
    return reply({ ok: true, result: await runMemoryRequest(memory, args) });
  } catch (error) {
    return reply({ ok: false, error: error instanceof Error ? error.message : "Memory request failed." });
  }
};
