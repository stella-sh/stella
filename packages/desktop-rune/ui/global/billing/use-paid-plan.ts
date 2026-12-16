import { isPaidBillingPlan } from "@stella/contracts/billing-plans";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useBackendValue } from "@/platform/backend/use-backend-view";

/** Undefined while signed in and not yet known. */
export function usePaidPlan(): boolean | undefined {
  const { isAuthenticated } = useAuthState();
  const status = useBackendValue("billing.status", isAuthenticated ? {} : "skip");
  if (!isAuthenticated) return false;
  return status ? isPaidBillingPlan(status.plan) : undefined;
}