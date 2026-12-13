import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AntigravityPlan } from "@stella/contracts/engine-model-catalog";
import type { PlanUsage, PlanWindow } from "@stella/contracts/plan-usage";
import { ANTIGRAVITY_APP_DATA_DIR, antigravityCliEnv, antigravityTokenFile } from "./antigravity-cli-status.js";

const run = promisify(execFile);
type Bucket = { window?: string; remaining_fraction?: number; reset_time?: string };
type Summary = { command?: { data?: { groups?: { name?: string; buckets?: Bucket[] }[] } } };

// ACP reports context size, not allowance. `agy usage` reports allowance but doesn't
// take ACP's --gemini-dir or --app-data-dir. Give it a private home pointing only
// at the running profile. Never copy a login or consult the user's standalone CLI.
const quota = async (executable: string, home: string, sampledAt: number): Promise<PlanWindow | undefined> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "stella-agy-"));
  const folder = path.join(root, ".gemini");
  const profile = path.join(folder, "antigravity-cli");
  try {
    await mkdir(folder);
    await symlink(path.resolve(home, ANTIGRAVITY_APP_DATA_DIR), profile, "junction");
    const { stdout } = await run(executable, ["usage", "--json"], {
      cwd: root,
      env: { ...process.env, ...antigravityCliEnv(folder), HOME: root, USERPROFILE: root },
      windowsHide: true,
      timeout: 3_000,
    });
    const summary = JSON.parse(stdout) as Summary;
    const buckets = summary.command?.data?.groups?.find((group) => /\bGemini\b/iu.test(group.name ?? ""))?.buckets;
    for (const period of ["week", "5h"] as const) {
      const bucket = buckets?.find(({ window }) => window === (period === "week" ? "weekly" : "5h"));
      const fraction = bucket?.remaining_fraction;
      const resetAt = Date.parse(bucket?.reset_time ?? "");
      if (typeof fraction === "number" && fraction >= 0 && fraction <= 1 && resetAt > sampledAt) {
        return { period, left: fraction * 100, sampledAt, resetAt };
      }
    }
  } finally {
    // Never recurse into a tree that still contains a profile junction.
    await unlink(profile).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rm(root, { force: true, recursive: true });
  }
};

// Coalesce simultaneous sessions and throttle failures too. Never cache credentials.
let latest: { account: string; at: number; sample: Promise<PlanWindow | undefined> } | undefined;

export const sampleAntigravityPlan = (executable: string, home: string, plan?: AntigravityPlan): (() => PlanUsage) => {
  const tier = plan?.name?.replace(/^Google AI\s+/iu, "") || plan?.tier;
  const receipt: PlanUsage = { provider: "gemini", ...(tier ? { tier } : {}) };
  // Only sample when we can identify the active login. A keychain-only profile
  // or an older CLI without `usage` can still report its tier and token counts.
  const sample = async () => {
    const login = JSON.parse(await readFile(antigravityTokenFile(home), "utf8")) as { id_token_email?: string };
    const email = login.id_token_email?.trim().toLowerCase();
    if (!email) return;
    const account = createHash("sha256").update(`gemini:${email}`).digest("hex").slice(0, 24);
    receipt.account = account;
    const at = Date.now();
    if (latest?.account !== account || at - latest.at >= 30_000) {
      latest = { account, at, sample: quota(executable, home, at).catch(() => undefined) };
    }
    const before = await latest.sample;
    if (before && before.resetAt > at) receipt.before = before;
  };
  void sample().catch(() => undefined);
  // Snapshot only what arrived while the CLI was working. Never delay a reply.
  return () => ({ ...receipt });
};