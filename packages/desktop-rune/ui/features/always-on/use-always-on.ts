import { useCallback } from "react";
import { TOP_TIER_PLAN_NAMES, type AlwaysOnChoice } from "@stella/contracts/always-on";
import type { AlwaysOnStatus } from "@stella/contracts/always-on-status";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useT } from "@/shared/i18n";

export type AlwaysOn = {
  status: AlwaysOnStatus | undefined;
  answer: (choice: AlwaysOnChoice) => Promise<void>;
};

/** The account's Always-on choice and eligibility; undefined while signed out, loading, or on a backend without it. */
export function useAlwaysOn(): AlwaysOn {
  const { isCloudConversationReady } = useCloudConversationSession();
  const view = useBackendView("alwaysOn.status", isCloudConversationReady ? {} : "skip");
  const answer = useCallback(async (choice: AlwaysOnChoice) => {
    await backendClient.call("preferences.set", { alwaysOn: choice });
  }, []);
  return { status: isCloudConversationReady ? view.value : undefined, answer };
}

export function useAlwaysOnPlansText(status: AlwaysOnStatus | undefined): string | null {
  const t = useT();
  if (!status || status.plans.length === 0) return null;
  const places = status.plans.map((place) =>
    place.where === "cloud"
      ? t("settings.alwaysOn.planInCloud", { plan: TOP_TIER_PLAN_NAMES[place.plan] })
      : t("settings.alwaysOn.planOnComputer", {
          plan: TOP_TIER_PLAN_NAMES[place.plan],
          computer: place.computer ?? t("settings.alwaysOn.aComputer"),
        }),
  );
  return t("settings.alwaysOn.uses", { plans: [...new Set(places)].join(", ") });
}
