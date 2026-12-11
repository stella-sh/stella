import { useEffect, useState } from "react";
import { useOnboardingState } from "@/global/onboarding/use-onboarding-state";
import {
  dismissPostOnboardingHint,
  seedPostOnboardingHints,
} from "@/global/onboarding/post-onboarding-hints";
import { platformCapabilities } from "@/platform/capabilities";
import { notify } from "@/features/notifications/notification-store";
import { useT } from "@/shared/i18n";
import {
  finishNudge,
  noteOpenedToday,
  startUsageNudges,
  useNudgeDue,
} from "./usage-nudges-store";

const PHONE_APP_NOTIFICATION_ID = "phone-app-nudge";

const finishPhoneApp = () => {
  finishNudge("phoneApp");
  dismissPostOnboardingHint("connect");
};

const openPhoneDialog = () => {
  void import("@/app/route-store").then(({ router }) => {
    void router.navigate({
      to: ".",
      search: (prev) => ({ ...prev, dialog: "connect" }),
    });
  });
};

export function UsageNudges() {
  const t = useT();
  const { completed, hydrated } = useOnboardingState();
  const due = useNudgeDue("phoneApp");
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (!hydrated) return;
    startUsageNudges(completed);
    noteOpenedToday();
  }, [completed, hydrated]);

  const phoneDue = completed && platformCapabilities.phoneAccess && due;

  useEffect(() => {
    if (!phoneDue || shown) return;
    setShown(true);
    seedPostOnboardingHints();
    notify({
      id: PHONE_APP_NOTIFICATION_ID,
      kind: "info",
      title: t("nudges.phoneApp.title"),
      detail: t("nudges.phoneApp.detail"),
      actions: [
        {
          label: t("global.integrations.getApp.title"),
          primary: true,
          run: () => {
            finishPhoneApp();
            openPhoneDialog();
          },
        },
      ],
    });
  }, [phoneDue, shown, t]);

  return null;
}
