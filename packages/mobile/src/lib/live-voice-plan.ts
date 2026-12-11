import { isPaidBillingPlan } from "@stella/contracts/billing-plans";
import { authClient } from "./auth-client";
import { useBackendView } from "./backend";
import { isSelfHostedLaunch } from "./server-registry";

/**
 * Live voice on the phone runs on Stella's voice, which only the paid plans
 * include; a self-hosted server has no plans. Signed out or on Free it isn't
 * offered (the backend refuses it too).
 */
export const useLiveVoicePlan = (): boolean => {
  const session = authClient.useSession();
  const signedIn = Boolean(session.data?.user);
  const billing = useBackendView(
    "billing.status",
    signedIn && !isSelfHostedLaunch ? {} : "skip",
  ).value;
  return isSelfHostedLaunch || isPaidBillingPlan(billing?.plan);
};
