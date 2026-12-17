import { planAccountKey, type PlanUsage, type PlanWindow } from "@stella/contracts/plan-usage";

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

const ASK_EVERY_MS = 3 * 60_000;
const sampled = new Map<string, { at: number; window?: PlanWindow }>();

type UsageWindow = { utilization?: unknown; utilization_precise?: unknown; resets_at?: unknown } | null;

const usageWindow = (limits: Record<string, UsageWindow> | null | undefined): PlanWindow | undefined => {
  const sampledAt = Date.now();
  for (const [key, period] of [["seven_day", "week"], ["five_hour", "5h"]] as const) {
    const window = limits?.[key];
    const used = window?.utilization_precise ?? window?.utilization;
    const resetAt = typeof window?.resets_at === "string" ? Date.parse(window.resets_at) : Number.NaN;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || !(resetAt > sampledAt)) continue;
    return { period, left: Math.max(0, 100 - used), resetAt, sampledAt };
  }
  return undefined;
};

const newest = (...windows: (PlanWindow | undefined)[]): PlanWindow | undefined =>
  windows.reduce((best, window) => (window && (!best || window.sampledAt > best.sampledAt) ? window : best), undefined);

/** Bound to the actual CLI process/login, never the account selected in Settings. */
export const createClaudePlanMeter = (login: { email?: string; plan?: string }) => {
  const tier = tiers.get(login.plan?.toLowerCase() ?? "");
  const account = planAccountKey("claude", login.email);
  const identity: PlanUsage = { provider: "claude", ...(tier ? { tier } : {}), ...(account ? { account } : {}) };
  let current = identity;
  let asking: string | undefined;
  const note = (window: PlanWindow) => {
    if (window.sampledAt <= (newest(current.after, current.before)?.sampledAt ?? 0)) return;
    current = current.after ? { ...current, after: window } : { ...current, before: window };
  };
  return {
    /** Asks this Claude Code process for its plan's usage. It answers without a model call. */
    ask(write: (line: string) => void) {
      if (!account) return;
      const last = sampled.get(account);
      if (last && Date.now() - last.at < ASK_EVERY_MS) {
        if (last.window) note(last.window);
        return;
      }
      asking = `stella-usage-${crypto.randomUUID()}`;
      sampled.set(account, { ...last, at: Date.now() });
      write(JSON.stringify({ type: "control_request", request_id: asking, request: { subtype: "get_usage", skip_behaviors: true } }));
    },
    /** Takes the answer to `ask`; false for every other line. */
    answered(line: Record<string, unknown>): boolean {
      if (!asking || line.type !== "control_response") return false;
      const reply = line.response as { request_id?: unknown; response?: { rate_limits?: Record<string, UsageWindow> | null } } | undefined;
      if (reply?.request_id !== asking) return false;
      asking = undefined;
      const window = usageWindow(reply.response?.rate_limits);
      if (window && account) {
        sampled.set(account, { at: window.sampledAt, window });
        note(window);
      }
      return true;
    },
    observe(line: Record<string, unknown>) {
      if (line.type === "stream_event" && (line.event as { type?: unknown } | undefined)?.type === "message_start") {
        const before = newest(current.after, current.before);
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

export type ClaudePlanMeter = ReturnType<typeof createClaudePlanMeter>;
