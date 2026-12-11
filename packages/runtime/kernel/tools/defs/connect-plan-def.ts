export const CONNECT_PLAN_TOOL_NAME = "connect_plan";

export const CONNECT_PLAN_TOOL_LABEL = "Connect a plan";

export const CONNECT_PLAN_PLANS = ["claude", "chatgpt", "gemini"] as const;
export type ConnectPlanToolPlan = (typeof CONNECT_PLAN_PLANS)[number];

export const CONNECT_PLAN_TOOL_DESCRIPTION =
  "Put buttons under your reply that connect a Claude, ChatGPT or Gemini plan the user already pays for (about $20 a month), so Stella runs on that AI at no extra cost. Connecting takes the user one tap and a sign-in, and then this request continues on that AI by itself. Only does something while you run on Stella's built-in AI.";

export const CONNECT_PLAN_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    recommended: {
      type: "string",
      enum: [...CONNECT_PLAN_PLANS],
      description: "Optional: the AI that suits this request best, listed first.",
    },
  },
  additionalProperties: false,
};

export const CONNECT_PLAN_TOOL_RESULT =
  "Connect buttons for Claude, ChatGPT and Gemini follow your reply. Once the user connects one, this request continues on that AI by itself.";

export type ConnectPlanToolDetails = { connectPlan: { recommended?: ConnectPlanToolPlan } };
