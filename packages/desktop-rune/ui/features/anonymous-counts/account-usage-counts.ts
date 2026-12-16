import { useEffect } from "react";
import type { UsageCountsChoice } from "@stella/contracts/backend/preferences";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";

const RETRY_MS = 60_000;

let wanted: UsageCountsChoice | null = null;

/** Takes the switch's new position to the account, again until it is stored or the switch moves. */
export const setAccountUsageCounts = async (choice: UsageCountsChoice): Promise<void> => {
  wanted = choice;
  try {
    await backendClient.call("preferences.set", { usageCounts: choice });
    if (wanted === choice) wanted = null;
  } catch {
    setTimeout(() => {
      if (wanted === choice) void setAccountUsageCounts(choice);
    }, RETRY_MS);
  }
};

/** Keeps the account's counts choice in step with this computer's switch; off on any computer wins. */
export function AccountUsageCountsBridge() {
  const { isCloudConversationReady } = useCloudConversationSession();
  const account = useBackendValue("preferences.get", isCloudConversationReady ? {} : "skip");
  const choice = account?.usageCounts;

  useEffect(() => {
    if (choice === undefined || choice === "off") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const mirror = async () => {
      try {
        const here = await window.desktop?.system?.getAnonymousCounts?.();
        if (cancelled || !here?.available) return;
        if (here.turnedOff) await setAccountUsageCounts("off");
        else if (here.enabled && choice === null) {
          await backendClient.call("preferences.set", { usageCounts: "on", usageCountsIfUnset: true });
        }
      } catch {
        if (!cancelled) timer = setTimeout(() => void mirror(), RETRY_MS);
      }
    };
    void mirror();
    const unsubscribe = window.desktop?.system?.onTelemetryOptInChanged?.(() => void mirror());
    return () => {
      cancelled = true;
      clearTimeout(timer);
      unsubscribe?.();
    };
  }, [choice, account?.telemetryEnabled]);

  return null;
}
