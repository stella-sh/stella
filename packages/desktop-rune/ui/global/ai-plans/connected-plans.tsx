import { isEngineConnectionUsable } from "@stella/contracts/backend/engines";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import { useChatGptProfiles } from "@/features/chatgpt/use-chatgpt-profiles";
import { useClaudeLocalAccounts } from "@/features/claude/use-claude-local-accounts";
import { useOtherComputers } from "@/features/execution-placement/use-model-destination";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useT } from "@/shared/i18n";
import { BrandIcon } from "../../kit";
import { fontSize, look, useTokens } from "../../theme";

const PLANS = [
  { id: "claude", brand: "anthropic", engine: "claude-code", nameKey: "settings.engineAccounts.claudeTitle" },
  { id: "chatgpt", brand: "openai", engine: "chatgpt", nameKey: "settings.engineAccounts.chatgptTitle" },
  { id: "gemini", brand: "gemini", engine: "antigravity", nameKey: "settings.engineAccounts.antigravityTitle" },
] as const;

/** Plans signed in on this computer, in the cloud or on another of the account's computers. */
export function usePlansConnectedAnywhere() {
  const { isAuthenticated } = useAuthState();
  const cloud = useCloudEngines(isAuthenticated);
  const claude = useClaudeLocalAccounts();
  const chatgpt = useChatGptProfiles();
  const gemini = useAntigravity().status;
  const { computers } = useOtherComputers();
  const inCloud = (provider: string) => (cloud?.connections ?? []).some((row) => row.provider === provider && isEngineConnectionUsable(row));
  const here = {
    claude: claude.configs.some((config) => config.loggedIn) || inCloud("anthropic"),
    chatgpt: chatgpt.usable || inCloud("chatgpt"),
    gemini: Boolean(gemini?.signedIn),
  };
  return PLANS.filter((plan) => here[plan.id] || computers.some((computer) => computer.signedIn.includes(plan.engine)));
}

export function ConnectedPlanMarks({ plans }: { plans: ReturnType<typeof usePlansConnectedAnywhere> }) {
  const t = useT();
  const tk = useTokens();
  if (plans.length === 0) {
    return <text {...look(fontSize.xs, 400)} color={tk.c.textWeak} shrink={false}>{t("cloudConnector.connect")}</text>;
  }
  return (
    <row gap={6} align="center" shrink={false} label={plans.map((plan) => t(plan.nameKey)).join(", ")}>
      {plans.map((plan) => <BrandIcon key={plan.id} brand={plan.brand} size={14} />)}
    </row>
  );
}
