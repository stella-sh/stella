import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { defineDoc, type ModelRef } from "@earendil-works/pi-durable";
import type { AgentWorkspaceSize } from "@stella/contracts/turn-plane/turn-start";
import { boundedReplay } from "./doc-checkpoint.ts";

export type StellaAgentRole = {
  agentType: "orchestrator" | "general";
  /** `messages`: the reply-only agent of an @stella mention; only MESSAGES_AGENT_TOOLS are enabled for it. */
  toolset?: "messages";
  depth: number;
  description?: string;
  threadId?: string;
  parentConversationId?: number;
  startedBy?: { threadId: string; label: string };
  moving?: { deviceId: string; name: string; brief: string; key: string; model?: string; sent?: true };
  switching?: { runsOn: SwitchedRunsOn; label: string; brief: string; key: string };
  switches?: number;
  waiting?: { waitingFor: string; afterEntry?: number };
  done?: { text: string; callIds: string[] };
  messaged?: string[];
  /** The newest entry whose message to the starter was delivered: it answers every starter input before it. */
  starterAckAt?: number;
  awaitingStarter?: true;
  peers?: string[];
  notes?: StellaPendingNote[];
  stellaReplied?: { tool: string; at: number };
  askingStella?: { key: string; reply?: string };
  workspace?: AgentWorkspaceSize;
  longCallsTold?: string[];
};

export type SwitchedRunsOn = { model: ModelRef; thinkingLevel?: ModelThinkingLevel };

export type StellaPendingNote = {
  callId: string;
  key: string;
  message: string;
  from: { threadId: string; label: string };
  remote?: true;
  to?: string;
};

export const StellaAgentDoc = defineDoc<StellaAgentRole>({
  kind: "stella.agent",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ agentType: "orchestrator", depth: 0 }),
  checkpointWhen: boundedReplay,
});

export { MAX_AGENT_DEPTH } from "@stella/contracts/agent-depth";
