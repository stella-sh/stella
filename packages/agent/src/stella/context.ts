import type { Context } from "@earendil-works/chord/context";
import type { ExecutionContextSnapshot } from "@stella/contracts/execution-context";
import type { StellaPromptEnvironment } from "@stella/contracts/stella-prompts";
import type { AccountStanding } from "@stella/contracts/account-standing";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { StellaAgentRole } from "./agent-doc.ts";

export type StellaAgentPromptId = "agents/orchestrator.md" | "agents/general.md";

export type StellaMemory = {
  enabled: boolean;
  main?: string;
  rules?: string;
  /** When the user last erased Memory (ms); conversations from before it stay. */
  erasedAt?: number;
};

export type StellaAccount = { signedIn: false } | { signedIn: true; standing?: AccountStanding };

export type StellaContextSources = {
  readonly env: StellaPromptEnvironment;
  readonly homeFolders?: { readonly home: string; readonly stellaHome: string };
  agentPrompt(id: StellaAgentPromptId, context: Context): Promise<string | undefined>;
  personality(context: Context): Promise<string | undefined>;
  memory(context: Context): Promise<StellaMemory>;
  taskMemory?(context: Context): Promise<{ main?: string; rules?: string } | undefined>;
  skillsCatalog(context: Context): Promise<string | undefined>;
  executionContext(conversationId: ConversationId, context: Context): Promise<ExecutionContextSnapshot | undefined>;
  placement?(context: Context): Promise<string | undefined>;
  account?(context: Context): Promise<StellaAccount | undefined>;
  locale?(context: Context): Promise<string | undefined>;
  codeHistory?(agentType: StellaAgentRole["agentType"], context: Context): Promise<boolean>;
  workerGuidance?(context: Context): Promise<string | undefined>;
};
