import { standingRulesSection } from "@stella/agent/stella/standing-rules";
import { ownerGateStub } from "../rpc-release.js";
import { ownerMemoryWorld, readTaskMemory } from "../world-memory.js";
import type { TurnRequest } from "./shared/types.js";

export const agentRulesSection = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES" | "WORLDS">,
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "ownerPurgeGeneration">,
  preclaimed?: { memoryEnabled?: boolean; worldMemoryEmpty?: boolean },
): Promise<string | undefined> => {
  if (preclaimed?.memoryEnabled === false || preclaimed?.worldMemoryEmpty === true) {
    return undefined;
  }
  try {
    if (preclaimed?.memoryEnabled !== true) {
      if (!turn.ownerPurgeGeneration) return undefined;
      const context = await ownerGateStub(env.OWNER_GATES, turn.ownerId).homeContext(
        turn.ownerGeneration,
        turn.ownerPurgeGeneration,
      );
      if (!context.memory.preference.memoryEnabled || context.worldMemoryEmpty === true) {
        return undefined;
      }
    }
    return standingRulesSection(await readTaskMemory(await ownerMemoryWorld(env.WORLDS, turn.ownerId)));
  } catch {
    return undefined;
  }
};
