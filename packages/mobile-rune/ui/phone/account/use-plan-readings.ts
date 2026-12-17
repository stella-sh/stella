import { useEffect, useMemo, useState } from "react";
import type { EngineSettings } from "@stella/contracts/backend/engines";
import { planAccountKey, type PlanReading } from "@stella/contracts/plan-usage";

const accountKeys = new Map<string, string | undefined>();
const accountKey = (email: string | undefined): string | undefined => {
  if (!email) return undefined;
  if (!accountKeys.has(email)) accountKeys.set(email, planAccountKey("claude", email));
  return accountKeys.get(email);
};

/**
 * How much of a connected plan is left, as the account's computers and cloud last reported it. Undefined for a login
 * nobody has reported, and once its window has reset. A Gemini login has no email here, so its newest reading counts.
 */
export function usePlanReadings(engines: EngineSettings | undefined): (provider: "claude" | "gemini", email?: string) => PlanReading | undefined {
  const reported = engines?.planReadings;
  const [now, setNow] = useState(Date.now);
  const current = useMemo(
    () => (reported ?? []).filter((reading) => reading.resetAt > Math.max(now, Date.now())).sort((a, b) => b.sampledAt - a.sampledAt),
    [reported, now],
  );
  useEffect(() => {
    if (current.length === 0) return;
    const next = Math.min(...current.map((reading) => reading.resetAt));
    // A timer longer than 2^31 ms fires at once.
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2 ** 31 - 1, Math.max(0, next - Date.now()) + 1));
    return () => clearTimeout(timer);
  }, [current]);
  return (provider, email) => {
    if (provider === "gemini") return current.find((reading) => reading.provider === "gemini");
    const account = accountKey(email);
    return account ? current.find((reading) => reading.provider === provider && reading.account === account) : undefined;
  };
}