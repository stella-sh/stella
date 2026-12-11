export type ConnectPlanReason = "allowance" | "allowance-near" | "no-engine" | "stronger-model";

export type ConnectPlanOptionId = "chatgpt" | "claude" | "gemini";

export type ConnectPlanNoticeState = {
  reason: ConnectPlanReason;
  resend?: () => void;
  /** The plan the user already picked (a button under a message): its sign-in starts at once. */
  autoRun?: ConnectPlanOptionId;
};
