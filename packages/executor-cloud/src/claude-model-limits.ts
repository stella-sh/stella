import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { claudeModelFamilyOf, claudeModelLimitExpiry, ClaudeModelLimits, type ClaudeModelFamily } from "@stella/contracts/claude-usage-limit";
import { isCloudClaudeAccountKey } from "@stella/contracts/cloud-native-state";
import { CLOUD_HOST_STATE } from "./cloud-process-isolation.js";
import { createHash } from "node:crypto";
import type { ClaudeLoginPlan } from "@stella/contracts/claude-plan";

/**
 * The plan of the cloud Claude login in `accountDirectory`, from the credentials Claude Code keeps there. A cloud login
 * keeps no seat tier, so a Team or Enterprise seat reads as unknown (contracts/claude-plan.ts leaves those as they are).
 */
export const readCloudClaudePlan = async (accountDirectory: string): Promise<ClaudeLoginPlan> => {
  try {
    const parsed = JSON.parse(await readFile(path.join(accountDirectory, ".credentials.json"), "utf8")) as {
      claudeAiOauth?: { subscriptionType?: unknown };
    };
    const plan = parsed.claudeAiOauth?.subscriptionType;
    return typeof plan === "string" && plan.trim() ? { plan: plan.trim() } : {};
  } catch {
    return {};
  }
};

/**
 * Whether this thread is yet to be told its Fable pick runs on Opus on its login's plan; marks it told. Each cloud turn
 * is a new executor process, so the mark lives with the host's state, outside the agent's mounts.
 */
export const firstFableCreditsNotice = async (threadId: string): Promise<boolean> => {
  const dir = path.join(CLOUD_HOST_STATE, "claude-fable-credits");
  const file = path.join(dir, createHash("sha256").update(threadId).digest("hex").slice(0, 32));
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(file, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code !== "EEXIST";
  }
};

/** Each cloud turn is a new executor process. Keep the observations outside the agent's mounts, one atomic file per
 * account and family so simultaneous turns observing different limits don't overwrite each other. Cache only: a
 * missing or unavailable cache lets the CLI try the user's pick and report the current limit itself. */
export const readCloudModelLimits = async (account: string) => {
  if (!isCloudClaudeAccountKey(account)) throw new Error("Invalid Claude account key.");
  const dir = path.join(CLOUD_HOST_STATE, "claude-model-limits", account);
  const read = (name: string) => readFile(path.join(dir, name), "utf8").catch(() => "");
  const write = async (name: string, value: string) => {
    const file = path.join(dir, name);
    const temp = `${file}.${crypto.randomUUID()}`;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(temp, value, { flag: "wx", mode: 0o600 });
      await rename(temp, file);
    } catch {
      await rm(temp, { force: true }).catch(() => undefined);
      console.warn("[cloud-claude] Couldn't cache a model-limit observation.");
    }
  };
  const limits = new ClaudeModelLimits();
  const families = ["fable", "opus", "sonnet"] as const;
  const [resolved] = await Promise.all([read("default"), ...families.map(async (family) => {
    const until = Number(await read(family));
    if (Number.isFinite(until) && until > Date.now()) limits.note(account, family, until);
  })]);
  return {
    defaultFamily: claudeModelFamilyOf(resolved),
    rememberDefault: (family: ClaudeModelFamily) => write("default", family),
    standIn: (family: ClaudeModelFamily) => limits.standIn(account, family),
    async note(family: ClaudeModelFamily, until: number) {
      const now = Date.now();
      const expires = claudeModelLimitExpiry(until, now);
      const next = limits.note(account, family, expires, now);
      await write(family, String(expires));
      return next;
    },
  };
};
