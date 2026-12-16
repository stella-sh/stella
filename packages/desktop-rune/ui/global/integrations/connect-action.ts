import { router } from "@/app/route-store";
import { dismissPostOnboardingHint } from "@/global/onboarding/post-onboarding-hints";

export const openPhoneDialog = (): void => {
  dismissPostOnboardingHint("connect");
  void router.navigate({ to: ".", search: (prev) => ({ ...prev, dialog: "connect" }) });
};
