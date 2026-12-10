// The phone's composer pill: the desktop's quiet "connect your plan" line, except that an account
// without Stella's models hears that Stella runs on its own AI (never "You're on Starter AI"), the
// line opens the phone's connect card, and a signed-out phone (its computer picks the AI) shows none.
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useT } from "@/shared/i18n";
import {
  fetchLocalModelPreferences,
  getCachedLocalModelPreferences,
  seedLocalModelPreferences,
  useConnectPlanPill as useDesktopConnectPlanPill,
  useLocalModelPreferences,
  useOnStellaModel,
} from "@/features/chat/connect-plan/use-connect-plan-pill";
import { openConnectAi } from "../../../../../../ui/phone/connect-ai/ai-ready";

export type { LocalModelPreferencesSnapshot, LocalModelPreferencesValue } from "@/features/chat/connect-plan/use-connect-plan-pill";
export { fetchLocalModelPreferences, getCachedLocalModelPreferences, seedLocalModelPreferences, useLocalModelPreferences, useOnStellaModel };

export function useConnectPlanPill(conversationId: string | null) {
  const t = useT();
  const pill = useDesktopConnectPlanPill(conversationId);
  const { isAuthenticated } = useAuthState();
  const billing = useBackendValue("billing.status", pill && isAuthenticated ? {} : "skip");
  if (!pill || !isAuthenticated) return null;
  const open = openConnectAi;
  if (billing?.hostedModels === false) return { ...pill, lead: t("mobile.connectAi.pillLead"), action: t("mobile.connectAi.title"), open };
  return { ...pill, open };
}

export type ConnectPlanPill = NonNullable<ReturnType<typeof useConnectPlanPill>>;