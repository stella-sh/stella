import { useCallback, useEffect, useMemo, useState } from "react";
import { currentPlanReadings, planAccountKey, type PlanReading } from "@stella/contracts/plan-usage";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { createResourceStore, useResourceStore } from "@/shared/lib/resource-cache";

export type PlanReadingOf = (provider: PlanReading["provider"], email: string | undefined) => PlanReading | undefined;

const KEY = "computer" as const;

const store = createResourceStore<typeof KEY, PlanReading[]>({
  fetcher: async () => (await window.desktop?.planReadings?.list()) ?? [],
});

window.desktop?.planReadings?.onChanged(() => void store.ensure(KEY, { force: true }).catch(() => undefined));

const useUnexpired = (readings: PlanReading[] | undefined): PlanReading[] | undefined => {
  const [now, setNow] = useState(Date.now);
  const unexpired = useMemo(() => readings?.filter((reading) => reading.resetAt > Math.max(now, Date.now())), [readings, now]);
  useEffect(() => {
    if (!unexpired?.length) return;
    const next = Math.min(...unexpired.map((reading) => reading.resetAt));
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()) + 1);
    return () => window.clearTimeout(timer);
  }, [unexpired]);
  return unexpired;
};

/**
 * The newest unexpired reading for a login; undefined where its provider never reported one. Gemini signs in without
 * telling the UI its email: leave it out to read the Google account signed in on this computer.
 */
export const usePlanReadings = (): PlanReadingOf => {
  const { isAuthenticated } = useAuthState();
  const here = useResourceStore(store, KEY).data;
  const synced = useCloudEngines(isAuthenticated)?.planReadings;
  const readings = useUnexpired(useMemo(() => currentPlanReadings([...(here ?? []), ...(synced ?? [])], Date.now()), [here, synced]));
  const { status: gemini } = useAntigravity();
  const geminiAccount = gemini?.signedIn ? gemini.planAccount : undefined;

  return useCallback<PlanReadingOf>(
    (provider, email) => {
      const account = provider === "gemini" && email === undefined ? geminiAccount : planAccountKey(provider, email);
      return readings?.find((reading) => reading.provider === provider && reading.account === account);
    },
    [geminiAccount, readings],
  );
};
