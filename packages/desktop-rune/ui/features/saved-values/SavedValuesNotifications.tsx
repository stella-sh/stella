import { useMemo } from "react";
import {
  useNotificationSource,
  type NotificationInput,
} from "@/features/notifications/notification-store";
import { useT } from "@/shared/i18n";
import { useSavedValuesSync } from "./use-saved-values-sync";

const OFFER_ID = "saved-values:elsewhere";

const day = (at: number) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
};

export function SavedValuesNotifications() {
  const t = useT();
  const { status, act } = useSavedValuesSync();
  const releases = status?.releases;
  const missed = status?.missed;
  const waiting = status?.standing === "waiting" ? status.waiting : undefined;
  const offered = Boolean(missed && waiting?.idle && status && status.records > 0);
  const names = waiting?.approvers?.join(" / ") || t("global.savedValuesDevices.otherDevice");
  const items = useMemo((): NotificationInput[] => {
    const firsts = new Map<string, NotificationInput>();
    for (const entry of [...(releases ?? [])].sort((a, b) => a.at - b.at)) {
      if (entry.refused) continue;
      const id = `saved-values:use:${entry.label}:${day(entry.at)}`;
      if (firsts.has(id)) continue;
      firsts.set(id, {
        id,
        kind: "info",
        title: t("global.savedValuesDevices.cloudUsed", { label: entry.label }),
        detail: entry.taskName,
        createdAt: entry.at,
        toast: false,
      });
    }
    if (offered) {
      firsts.set(OFFER_ID, {
        id: OFFER_ID,
        kind: "info",
        title: t("global.savedValuesDevices.unlockTitle"),
        detail: t("global.savedValuesDevices.getBody", { names }),
        offer: true,
        actions: [
          { label: t("settings.secureValues.useHere"), primary: true, run: () => act({ action: "askAgain" }) },
        ],
      });
    }
    return [...firsts.values()];
  }, [releases, offered, names, act, t]);
  useNotificationSource("saved-values", items);
  return null;
}
