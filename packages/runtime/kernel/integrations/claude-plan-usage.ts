import { createHash } from "node:crypto";
import type { PlanUsage, PlanWindow } from "@stella/contracts/plan-usage";

const tiers = new Map([
  ["pro", "Pro"],
  ["max", "Max"],
  ["team", "Team"],
  ["enterprise", "Enterprise"],
]);

type Window = { utilization?: unknown; resetsAt?: unknown };
type Limit = Window & { unifiedWindows?: Record<string, Window>; rateLimitType?: unknown };

/** Claude Code reports account-wide fractions, not charges. Prefer the all-model weekly window. */
const allowance = (info: Limit | undefined): PlanWindow | undefined => {
  const sampledAt = Date.now();
  for (const [key, period] of [["seven_day", "week"], ["five_hour", "5h"]] as const) {
    const window = info?.unifiedWindows?.[key] ?? (info?.rateLimitType === key ? info : undefined);
    const used = window?.utilization;
    const reset = window?.resetsAt;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 1) continue;
    if (typeof reset !== "number" || !Number.isFinite(reset) || reset * 1000 <= sampledAt) continue;
    return { period, left: 100 - used * 100, resetAt: reset * 1000, sampledAt };
  }
  return undefined;
};

/** Bound to the actual CLI process/login, never the account selected in Settings. No additional requests. */
export const createClaudePlanMeter = (login: { email?: string; plan?: string }) => {
  const tier = tiers.get(login.plan?.toLowerCase() ?? "");
  const email = login.email?.trim().toLowerCase();
  const account = email ? createHash("sha256").update(`claude:${email}`).digest("hex").slice(0, 24) : undefined;
  const identity: PlanUsage = { provider: "claude", ...(tier ? { tier } : {}), ...(account ? { account } : {}) };
  let current = identity;
  return {
    observe(line: Record<string, unknown>) {
      if (line.type === "stream_event" && (line.event as { type?: unknown } | undefined)?.type === "message_start") {
        const before = current.after ?? current.before;
        const now = Date.now();
        current = before && before.resetAt > now && now - before.sampledAt < 5 * 60_000 ? { ...identity, before } : identity;
      } else if (line.type === "rate_limit_event") {
        const after = allowance(line.rate_limit_info as Limit | undefined);
        if (after) current = { ...current, after };
      }
    },
    receipt: () => current,
  };
};
