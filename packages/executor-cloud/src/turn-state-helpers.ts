import type { AgentBackgroundWork } from "./code-wake-protocol.js";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { CloudCliTurnRoleInput } from "@stella/contracts/cloud-orchestrator-cli";
import type {
  TurnBrokerInput,
  TurnBrokerTurnStateCheckpointReceipt,
} from "@stella/contracts/turn-credential-broker";
import type { GeneralAgentPromptSkills } from "./general-agent-prompt.js";
import type { AgentHistoryRow } from "./agent-history.js";
import type {
  CloudClaudeAccountInput,
  NativeAgentTurnResult,
} from "./native-agent-turn.js";
import type { TurnCredentialBrokerClient } from "./turn-credential-broker.js";
import { markTurnStep } from "./turn-timing.js";
import type { WorldSyncAccess } from "./world-sync.js";

export type AgentTurnInput = CloudCliTurnRoleInput & {
  kind: "agent";
  ownerId: string;
  ownerGeneration: string;
  conversationId: string;
  threadId: string;
  turnId: string;
  attemptGeneration: number;
  prompt: string;
  nativeStateIntegrityKey: string;
  nativeStatePreviousIntegrityKeys?: string[];
  rebuildNativeSession?: boolean;
  adoptedNativeSession?: { sessionId: string; cliVersion: string; hydrated?: true };
  turnBroker: TurnBrokerInput;
  world: WorldSyncAccess;
  claudeAccount?: CloudClaudeAccountInput;
  handoffAtTokens?: number;
  codeWake?: { url: string; capability: string };
  resultFields?: string[];
  scheduled?: true;
  history?: AgentHistoryRow[];
  execution: CloudExecutionSelection;
  skills?: GeneralAgentPromptSkills;
};

export type AgentTurnTerminalResult = {
  outcome?: "completed";
  ok: boolean;
  finalText: string;
  error?: string;
  waitingFor?: string;
  wakers?: string[];
  finished?: true;
  admitted?: string[];
  backgroundWork?: AgentBackgroundWork;
  /** Only when asked for in resultFields: what the last end-of-turn saves could not save ({} = all saved). */
  workspaceSave?: { world?: string; drive?: string };
  checkpointPolicy?: "preserve_prior" | "builder_fallback";
  usage: { inputTokens: number; outputTokens: number; llmCalls: number };
  checkpointMs?: number;
  turnStateCheckpoint?: TurnBrokerTurnStateCheckpointReceipt;
  builderFallback?: {
    historyCursor: string;
    messages: Array<{ ordinal: number; role: string; payloadJson: string }>;
    nativeCheckpoint?: NativeAgentTurnResult["nativeStateCheckpoint"];
  };
};

export type AgentTurnResult = AgentTurnTerminalResult;

export const createBuilderFallbackAgentTurnResult = (args: {
  finalText: string;
  notice?: string;
  error?: string;
  waitingFor?: string;
  finished?: true;
  usage: AgentTurnTerminalResult["usage"];
  historyCursor: string;
  messages: NonNullable<AgentTurnTerminalResult["builderFallback"]>["messages"];
  nativeCheckpoint?: NonNullable<
    AgentTurnTerminalResult["builderFallback"]
  >["nativeCheckpoint"];
}): AgentTurnTerminalResult => ({
  ok: !args.error,
  finalText:
    `${args.finalText || (args.error || args.waitingFor || args.finished ? "" : "The agent finished without a report.")}${args.waitingFor || args.finished ? "" : (args.notice ?? "")}`.trim(),
  ...(args.error ? { error: args.error } : {}),
  ...(!args.error && args.waitingFor ? { waitingFor: args.waitingFor } : {}),
  ...(!args.error && args.finished ? { finished: true as const } : {}),
  checkpointPolicy: "builder_fallback",
  usage: args.usage,
  builderFallback: {
    historyCursor: args.historyCursor,
    messages: args.messages,
    ...(args.nativeCheckpoint
      ? { nativeCheckpoint: args.nativeCheckpoint }
      : {}),
  },
});

export const commitTurnStateBeforeTranscript = async (args: {
  historyCursor: string;
  nativeCheckpoint?: NativeAgentTurnResult["nativeStateCheckpoint"];
  broker: Pick<TurnCredentialBrokerClient, "commitTurnStateCheckpoint">;
  appendTranscript: () => Promise<void>;
}): Promise<TurnBrokerTurnStateCheckpointReceipt> => {
  const receipt = await args.broker.commitTurnStateCheckpoint({
    historyCursor: args.historyCursor,
    ...(args.nativeCheckpoint
      ? { nativeCheckpoint: args.nativeCheckpoint }
      : {}),
  });
  markTurnStep("turnStateCommitted");
  await args.appendTranscript();
  return receipt;
};

export const previousNativeStateIntegrityKeys = (input: {
  nativeStatePreviousIntegrityKeys?: unknown;
}): string[] =>
  Array.isArray(input.nativeStatePreviousIntegrityKeys)
    ? input.nativeStatePreviousIntegrityKeys.filter(
        (key): key is string =>
          typeof key === "string" && /^[0-9a-f]{64}$/.test(key),
      )
    : [];
