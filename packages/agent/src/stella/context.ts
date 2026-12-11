import type { Context } from "@earendil-works/chord/context";
import type { ExecutionContextSnapshot } from "@stella/contracts/execution-context";
import type { StellaPromptEnvironment } from "@stella/contracts/stella-prompts";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { StellaAgentRole } from "./agent-doc.ts";

export type StellaAgentPromptId = "agents/orchestrator.md" | "agents/general.md";

export type StellaMemory = {
  enabled: boolean;
  main?: string;
  rules?: string;
};

export type StellaAccountState = "signed_in" | "signed_out";

export type StellaContextSources = {
  readonly env: StellaPromptEnvironment;
  readonly homeFolders?: { readonly home: string; readonly stellaHome: string };
  agentPrompt(id: StellaAgentPromptId, context: Context): Promise<string | undefined>;
  personality(context: Context): Promise<string | undefined>;
  memory(context: Context): Promise<StellaMemory>;
  rules?(context: Context): Promise<string | undefined>;
  skillsCatalog(context: Context): Promise<string | undefined>;
  executionContext(conversationId: ConversationId, context: Context): Promise<ExecutionContextSnapshot | undefined>;
  /** Whether the user is signed in to a Stella account here; undefined when this host can't tell. */
  account?(context: Context): Promise<StellaAccountState | undefined>;
  locale?(context: Context): Promise<string | undefined>;
  codeHistory?(agentType: StellaAgentRole["agentType"], context: Context): Promise<boolean>;
  /** What a worker's prompt adds after the worker contract on this host (the cloud's workspace layout). */
  workerGuidance?(context: Context): Promise<string | undefined>;
};
