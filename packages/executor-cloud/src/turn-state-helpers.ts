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
  /**
   * How this thread's code keeper wakes it when background work (a code job, a background command) ends after the turn:
   * the cloud's wake route and a capability for this thread. Absent from an older Worker: nothing wakes it then.
   */
  codeWake?: { url: string; capability: string };
  /**
   * Optional result fields the Worker that wrote this input accepts. An older Worker rejects a result with a field it
   * doesn't know, so after a Worker-only rollback a newer executor still running in a container must not send one.
   */
  resultFields?: string[];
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
  /**
   * What can wake it while it waits (its `waitingFor`, as the list it was written from), so the account can tell a
   * wait only on teammates' possible replies and wake it once none is at work. Sent only to a Worker that lists it.
   */
  wakers?: string[];
  /** A finished task's quiet later turn: it stays finished and no report is filed (`finishedAgainResultJson`). */
  finished?: true;
  /**
   * Ids of steered messages this attempt's model took in: the durable copy of the receipts sent as each one landed, so
   * one whose receipt didn't get through is still settled once, not offered again. Sent only to a Worker that lists it.
   */
  admitted?: string[];
  /**
   * Background work (code jobs, background commands) still running as the turn ends: the container stays up for it,
   * and it wakes the thread when it ends. Sent only to a Worker that lists it.
   */
  backgroundWork?: AgentBackgroundWork;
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
