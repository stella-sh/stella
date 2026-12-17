import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AntigravityPlan } from "@stella/contracts/engine-model-catalog";
import type { PlanUsage, PlanWindow } from "@stella/contracts/plan-usage";
import { ACP_INITIALIZE, antigravityPlanAccount, callAntigravityAcp, knownAntigravityVersion } from "./antigravity-cli-status.js";

const SAMPLE_EVERY_MS = 60_000;
const SAMPLE_HOLDS_MS = 10 * 60_000;

/** Older versions send `/usage` to the model as a message. */
const answersUsage = (home: string): boolean => {
  const [major = 0, minor = 0, patch = 0] = (knownAntigravityVersion(home) ?? "").split(".").map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 31)));
};

const sessionFile = (home: string): string => path.join(home, "stella-usage-session.json");

const savedSession = (home: string): string | undefined => {
  try {
    const id: unknown = JSON.parse(readFileSync(sessionFile(home), "utf8"));
    return typeof id === "string" && id ? id : undefined;
  } catch {
    return undefined;
  }
};

const LINE = /^\s*-\s+(Weekly|Five Hour) Limit Remaining:\s+(\d+(?:\.\d+)?)%\s+\(resets (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})\b/u;

/** Reads the Gemini group of `/usage`, whose reset times are in this computer's time zone. */
const geminiWindow = (text: string, sampledAt: number): PlanWindow | undefined => {
  const windows = new Map<string, PlanWindow>();
  let gemini = false;
  for (const line of text.split("\n")) {
    const group = /^-\s+\*\*(.+)\*\*/u.exec(line)?.[1];
    if (group) gemini = /\bGemini\b/iu.test(group);
    const match = gemini ? LINE.exec(line) : null;
    if (!match) continue;
    const [year, month, day, hour, minute] = match.slice(3).map(Number) as [number, number, number, number, number];
    const resetAt = new Date(year, month - 1, day, hour, minute).getTime();
    const left = Number(match[2]);
    const period = match[1] === "Weekly" ? "week" : "5h";
    if (left <= 100 && resetAt > sampledAt) windows.set(period, { period, left, resetAt, sampledAt });
  }
  return windows.get("week") ?? windows.get("5h");
};

type Replies = readonly { result?: { sessionId?: unknown } }[];

const askUsage = async (executable: string, home: string, saved: string | undefined) => {
  const opened = (replies: Replies) => saved ?? String(replies[1]?.result?.sessionId ?? "");
  const folder = { cwd: home, mcpServers: [] };
  const { replies, text } = await callAntigravityAcp(executable, home, [
    { method: "initialize", params: ACP_INITIALIZE },
    saved ? { method: "session/resume", params: { sessionId: saved, ...folder } } : { method: "session/new", params: folder },
    { method: "session/prompt", params: (earlier: Replies) => ({ sessionId: opened(earlier), prompt: [{ type: "text", text: "/usage" }] }) },
    { method: "session/close", params: (earlier: Replies) => ({ sessionId: opened(earlier) }) },
  ]);
  return { sessionId: replies[1]?.error ? undefined : opened(replies), refused: Boolean(replies[1]?.error), text };
};

// `agy` keeps every session on disk and can't delete one, so all samples of a profile share one.
const quota = async (executable: string, home: string): Promise<PlanWindow | undefined> => {
  const saved = savedSession(home);
  let answer = await askUsage(executable, home, saved);
  if (saved && answer.refused) answer = await askUsage(executable, home, undefined);
  if (answer.sessionId && answer.sessionId !== saved) writeFileSync(sessionFile(home), JSON.stringify(answer.sessionId), { mode: 0o600 });
  return geminiWindow(answer.text, Date.now());
};

let latest: { account: string; at: number; sample: Promise<PlanWindow | undefined>; window?: PlanWindow } | undefined;

export const sampleAntigravityPlan = (executable: string, home: string, plan?: AntigravityPlan): (() => PlanUsage) => {
  const tier = plan?.name?.replace(/^Google AI\s+/iu, "") || plan?.tier;
  const receipt: PlanUsage = { provider: "gemini", ...(tier ? { tier } : {}) };
  const sample = async () => {
    const account = await antigravityPlanAccount(home);
    if (!account) return;
    receipt.account = account;
    const now = Date.now();
    const known = latest?.account === account ? latest.window : undefined;
    if (known && known.resetAt > now && now - known.sampledAt < SAMPLE_HOLDS_MS) receipt.before = known;
    if (!answersUsage(home)) return;
    if (latest?.account !== account || now - latest.at >= SAMPLE_EVERY_MS) {
      latest = { account, at: now, sample: quota(executable, home).catch(() => undefined), ...(known ? { window: known } : {}) };
    }
    const asked = latest;
    const window = await asked.sample;
    if (!window) return;
    asked.window = window;
    receipt.before = window;
  };
  void sample().catch(() => undefined);
  // Snapshot only what arrived while the CLI was working. Never delay a reply.
  return () => ({ ...receipt });
};
