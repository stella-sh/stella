export type ConnectPlanReason = "allowance" | "allowance-near" | "no-engine" | "stronger-model" | "own-ai";

/** Where a "Connect your AI" card came from: the step at launch, a send with no AI, a refusal from the backend, or Settings. */
export type OwnAiEntry = "launch" | "send" | "refused" | "settings";

export type ConnectPlanOptionId = "chatgpt" | "claude" | "gemini";

export type ConnectPlanNoticeState = {
  reason: ConnectPlanReason;
  resend?: () => void;
  autoRun?: ConnectPlanOptionId;
  entry?: OwnAiEntry;
};
