export type ConnectPlanReason = "allowance" | "allowance-near" | "no-engine" | "stronger-model" | "own-ai";

/** Where a "Connect your AI" card came from: the step at launch, a send with no AI, a refusal from the backend, Settings, or an App that asked the AI. */
export type OwnAiEntry = "launch" | "send" | "refused" | "settings" | "app";

export type ConnectPlanOptionId = "chatgpt" | "claude" | "gemini";

export type ConnectPlanNoticeState = {
  reason: ConnectPlanReason;
  resend?: () => void;
  autoRun?: ConnectPlanOptionId;
  entry?: OwnAiEntry;
};
