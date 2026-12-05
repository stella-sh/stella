export type ConnectPlanReason = "allowance" | "allowance-near" | "no-engine" | "stronger-model";

export type ConnectPlanOptionId = "chatgpt" | "claude" | "gemini";

export type ConnectPlanNoticeState = {
  reason: ConnectPlanReason;
  resend?: () => void;
  autoRun?: ConnectPlanOptionId;
};
