import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import type { ConnectPlanOptionId } from "@/features/chat/connect-plan/connect-plan-types";
import type { EventRecord } from "@/features/chat/lib/event-transforms";

export type TurnConnectPlan = { recommended?: ConnectPlanOptionId };

const PLANS: readonly string[] = ["claude", "chatgpt", "gemini"];

/** The connect buttons a reply asked for with `connect_plan` (its result's `connectPlan`). */
export const deriveTurnConnectPlan = (events: readonly EventRecord[]): TurnConnectPlan | null => {
  let found: TurnConnectPlan | null = null;
  for (const event of events) {
    if (!event || event.type !== "tool_result") continue;
    const payload = event.payload as
      | { toolName?: unknown; agentType?: unknown; error?: unknown; connectPlan?: unknown }
      | undefined;
    if (!payload || payload.toolName !== "connect_plan") continue;
    if (typeof payload.error === "string" && payload.error) continue;
    if (typeof payload.agentType === "string" && payload.agentType !== AGENT_IDS.ORCHESTRATOR) continue;
    const raw = payload.connectPlan as { recommended?: unknown } | undefined;
    if (!raw || typeof raw !== "object") continue;
    found =
      typeof raw.recommended === "string" && PLANS.includes(raw.recommended)
        ? { recommended: raw.recommended as ConnectPlanOptionId }
        : {};
  }
  return found;
};
