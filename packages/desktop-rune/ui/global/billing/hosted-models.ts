import { useEffect, useSyncExternalStore } from "react";
import type { BillingStatus } from "@stella/contracts/backend/billing";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { isSelfHostedServer, useSelfHostedServer, useServerFeature } from "@/platform/backend/server-discovery";
import { useBackendValue } from "@/platform/backend/use-backend-view";

/**
 * Whether this account may use Stella's own hosted models. Stella runs on the user's own AI; only a paying legacy
 * plan (Plus, Pro, Max) or credit bought before the change keeps Stella's models. A self-hosted server serves its own
 * models. Signed out there are none. A backend from before the change doesn't send the field, and there every
 * signed-in account had them.
 */
export const accountHasHostedModels = (args: {
  selfHosted: boolean;
  serverModels: boolean;
  signedIn: boolean;
  status: Pick<BillingStatus, "hostedModels" | "authenticated"> | null | undefined;
}): boolean | null => {
  if (args.selfHosted) return args.serverModels;
  if (!args.signedIn) return false;
  if (!args.status) return null;
  if (args.status.authenticated === false) return false;
  return args.status.hostedModels ?? true;
};

let known: boolean | null = null;
const listeners = new Set<() => void>();

const remember = (value: boolean | null): void => {
  if (value === null || value === known) return;
  known = value;
  for (const listener of listeners) listener();
};

/** The last answer any screen saw; null until one has. For code outside React (sends, notices). */
export const hostedModelsNow = (): boolean | null => (isSelfHostedServer() ? true : known);

/** Called when the backend refuses a hosted model because the account runs on its own AI. */
export const noteHostedModelsRefused = (): void => remember(false);

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useKnownHostedModels = (): boolean | null => useSyncExternalStore(subscribe, hostedModelsNow, () => null);

/** Null while the billing status loads. */
export function useHostedModels(): boolean | null {
  const selfHosted = useSelfHostedServer();
  const serverModels = useServerFeature("managedModels");
  const { hasConnectedAccount, isLoading } = useAuthSessionState();
  const status = useBackendValue("billing.status", hasConnectedAccount && !selfHosted ? {} : "skip");
  const value = isLoading
    ? null
    : accountHasHostedModels({ selfHosted, serverModels, signedIn: hasConnectedAccount, status });
  useEffect(() => remember(value), [value]);
  return value;
}