import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { defineDoc, type ConversationId, type ModelRef, type Tx } from "@earendil-works/pi-durable";
import type { StepCutCause } from "@stella/contracts/step-cuts";
import type { AgentWorkspaceSize } from "@stella/contracts/turn-plane/turn-start";
import { boundedReplay } from "./doc-checkpoint.ts";

export type StellaAgentRole = {
  agentType: "orchestrator" | "general";
  depth: number;
  description?: string;
  threadId?: string;
  parentConversationId?: number;
  startedBy?: { threadId: string; label: string };
  moving?: { deviceId: string; name: string; brief: string; key: string; model?: string; sent?: true };
  /** `taken`: the input that carries the brief on, and the turn that answered it, so inputs settled by the same turn don't too. */
  switching?: { runsOn: SwitchedRunsOn; label: string; brief: string; key: string; taken?: { input: string; answer: number } };
  switches?: number;
  /** The model Stella's cloud last named for it. A run that names it again changes nothing: only a new name is a new choice. */
  cloudModel?: string;
  /** It switched itself to another model since, and Stella's cloud has not taken that down yet. */
  ownModel?: true;
  /** The newest cut of a running step, noted by whoever made it just before making it. */
  cut?: { cause: StepCutCause; at: number };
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

export const noteStepCut = async (tx: Tx, conversationId: ConversationId, cause: StepCutCause): Promise<void> => {
  (await tx.doc(StellaAgentDoc, conversationId)).cut = { cause, at: Date.now() };
};

export { MAX_AGENT_DEPTH } from "@stella/contracts/agent-depth";
