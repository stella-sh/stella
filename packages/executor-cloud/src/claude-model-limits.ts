import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { claudeModelFamilyOf, claudeModelLimitExpiry, ClaudeModelLimits, type ClaudeModelFamily } from "@stella/contracts/claude-usage-limit";
import { isCloudClaudeAccountKey } from "@stella/contracts/cloud-native-state";
import { CLOUD_HOST_STATE } from "./cloud-process-isolation.js";
import { createHash } from "node:crypto";
import type { ClaudeLoginPlan } from "@stella/contracts/claude-plan";

/**
 * The plan of the cloud Claude login in `accountDirectory`, from the credentials Claude Code keeps (and updates) there.
 * The seat tier isn't in that file: the owner's store reads it and passes it with the turn's account.
 */
export const readCloudClaudePlan = async (accountDirectory: string): Promise<ClaudeLoginPlan & { verifiedAt?: number }> => {
  try {
    const parsed = JSON.parse(await readFile(path.join(accountDirectory, ".credentials.json"), "utf8")) as {
      claudeAiOauth?: { subscriptionType?: unknown; subscriptionTypeVerifiedAt?: unknown };
    };
    const plan = parsed.claudeAiOauth?.subscriptionType;
    const at = parsed.claudeAiOauth?.subscriptionTypeVerifiedAt;
    return typeof plan === "string" && plan.trim()
      ? { plan: plan.trim(), ...(typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? { verifiedAt: at } : {}) }
      : {};
  } catch {
    return {};
  }
};

export const firstFableCreditsNotice = async (threadId: string): Promise<boolean> => {
  const dir = path.join(CLOUD_HOST_STATE, "claude-fable-credits");
  const file = path.join(dir, createHash("sha256").update(threadId).digest("hex").slice(0, 32));
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(file, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    // No durable mark, no new notice: retrying on every turn would flood the conversation.
    return false;
  }
};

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
    const [until, chosen] = await Promise.all([read(family), read(`${family}.chosen`)]);
    if (!Number.isFinite(Number(until)) || Number(until) <= Date.now()) return;
    limits.note(account, family, Number(until));
    if (chosen === until) limits.choose(account, family);
  })]);
  return {
    defaultFamily: claudeModelFamilyOf(resolved),
    rememberDefault: (family: ClaudeModelFamily) => write("default", family),
    standIn: (family: ClaudeModelFamily) => limits.standIn(account, family),
    chosen: (family: ClaudeModelFamily) => limits.chosen(account, family),
    async choose(family: ClaudeModelFamily) {
      const found = limits.choose(account, family);
      if (found) await write(`${family}.chosen`, await read(family));
      return found;
    },
    async note(family: ClaudeModelFamily, until: number) {
      const now = Date.now();
      const expires = claudeModelLimitExpiry(until, now);
      const next = limits.note(account, family, expires, now);
      await write(family, String(expires));
      return next;
    },
  };
};
