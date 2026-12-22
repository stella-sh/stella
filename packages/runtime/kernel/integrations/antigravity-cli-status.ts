import { savedAgeMs } from "@stella/contracts/server-clock";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { antigravityPlanModels, antigravityReportedOf, type AntigravityPlan } from "@stella/contracts/engine-model-catalog";
import { planAccountKey } from "@stella/contracts/plan-usage";
import { forkTimeoutFiber } from "../cli/effect-runtime.js";
import { lagAwareTimeout } from "../shared/lag-aware-timeout.js";
import { antigravityCommand, isAntigravityStandIn } from "./stand-in/antigravity-cli-launch.js";

/**
 * Whether this computer is signed in to Google Antigravity, as Google's CLI
 * (`agy`) says itself. Where it keeps the sign-in (a file, the macOS Keychain)
 * is its own business and has changed between versions: Stella asks it over
 * ACP, which answers "Authentication required" to everything when signed out,
 * and remembers the answer beside the profile.
 */

export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-acp";
const ASK_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 3_000;
const SIGNED_IN_FRESH_MS = 5 * 60_000;
const SIGNED_OUT_FRESH_MS = 20_000;
const TIER_NOTED_MS = 60 * 60_000;
const TIER_RETRY_MS = 60 * 60_000;
const TIER_REFRESH_MS = 24 * 60 * 60_000;
const TIER_TRUSTED_MS = 3 * TIER_REFRESH_MS;
const AUTH_REQUIRED = -32000;

export const ACP_INITIALIZE = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "stella", title: "Stella", version: "1.0.0" },
};

export const antigravityHomeFor = (dataDir: string): string =>
  process.env.STELLA_ANTIGRAVITY_CLI_HOME?.trim() || path.join(dataDir, "antigravity-cli", "default");

/**
 * The CLI runs as Antigravity ships it, launched the way other Antigravity clients (T3 Code) launch it: its own
 * profile folder, no update checks of its own (Stella keeps it up to date), and no changes to its agent, compaction or
 * telemetry.
 */
export const antigravityCliEnv = (home: string): Record<string, string> => ({
  GEMINI_HOME: home,
  // agy's troubleshooting docs spell it "true"; the interactive CLI keeps updating itself with "1".
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  // A sign-in prints Google's page and takes its code, as it does over SSH.
  SSH_CONNECTION: process.env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
  BROWSER: process.platform === "win32" ? "rem" : "true",
});

export const antigravityAcpArgs = (home: string): string[] => [
  "acp",
  "--gemini-dir",
  home,
  "--app-data-dir",
  ANTIGRAVITY_APP_DATA_DIR,
];

export type AntigravityCliAnswer =
  | { ok: true; signedIn: boolean; usable: boolean }
  | { ok: false; problem: string };

type AcpReply = { id?: unknown; result?: any; error?: { code?: unknown; message?: unknown } };

export const callAntigravityAcp = async (
  executable: string,
  home: string,
  calls: { method: string; params: unknown | ((replies: readonly AcpReply[]) => unknown) }[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = ASK_TIMEOUT_MS,
): Promise<{ replies: AcpReply[]; text: string; problem?: string }> => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return await new Promise((resolve) => {
    const replies: AcpReply[] = [];
    let text = "";
    let stderr = "";
    let settled = false;
    const command = antigravityCommand(executable, antigravityAcpArgs(home));
    const child = spawn(command.command, command.args, {
      cwd: home,
      env: { ...env, ...antigravityCliEnv(home) },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const finish = (problem?: string) => {
      if (settled) return;
      settled = true;
      const answered = [...replies];
      stopTimer();
      const done = () => {
        stopClose();
        const detail = stderr.trim().split(/\r?\n/u).at(-1)?.slice(0, 300);
        resolve({ replies: answered, text, ...(problem ? { problem: detail ? `${problem} ${detail}` : problem } : {}) });
      };
      // Closing its input lets it end by itself; killing it leaves a crash file on Windows.
      const stopClose = forkTimeoutFiber(CLOSE_TIMEOUT_MS, () => {
        child.kill("SIGTERM");
        done();
      });
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return done();
      child.once("exit", done);
      child.stdin.end();
    };
    // Time Stella itself couldn't run (a stalled event loop on a computer under heavy load) isn't agy's: a check
    // that timed out on wall-clock time while Stella sat 34 s before sending its next call once read as signed out.
    const stopTimer = lagAwareTimeout(timeoutMs, () => finish("didn't answer Stella in time."));
    const send = (index: number) => {
      const call = calls[index];
      if (!call) return finish();
      const params = typeof call.params === "function" ? call.params(replies) : call.params;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: index + 1, method: call.method, params })}\n`);
    };
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => finish(`can't be run (${error.message}).`));
    child.on("close", (code, signal) => finish(`ended (${signal ?? code}) before it answered Stella.`));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2_000);
    });
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      // Ending the call closes agy's input, which cancels whatever it was still doing: a reply written after that
      // (an "Authentication required" from a boot cut short, as seen when the computer was too busy to answer in time)
      // says nothing about the sign-in, so only replies that came before the call ended count.
      if (settled) return;
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message: AcpReply & { method?: unknown; params?: any };
        try {
          message = JSON.parse(line) as AcpReply & { method?: unknown; params?: any };
        } catch {
          continue;
        }
        const update = message.method === "session/update" ? message.params?.update : undefined;
        if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") text += update.content.text;
        if (message.method !== undefined || message.id !== replies.length + 1) continue;
        replies.push(message);
        send(replies.length);
      }
    });
    send(0);
  });
};

export const isAntigravityAuthRequired = (error: unknown): boolean => {
  const { code, acpCode, message } = (error ?? {}) as { code?: unknown; acpCode?: unknown; message?: unknown };
  return Number(acpCode ?? code) === AUTH_REQUIRED || /authentication required/iu.test(String(message ?? ""));
};

/**
 * The Google account's own Gemini limit stopped the turn: its plan quota is used up and its AI credits can't cover
 * more (HTTP 402 Payment Required), or Google refused for quota (RESOURCE_EXHAUSTED) after the CLI's own retries.
 * Not a model's passing capacity shortage, which the CLI retries and reports differently.
 */
const ANTIGRAVITY_USAGE_LIMIT_TEXT =
  /exhausted your quota|individual quota|quota (?:is )?(?:reached|exhausted|exceeded|used up)|credits balance|out of credits|prepaid balance|payment required|resource_exhausted|\(code 402\)|\bhttp 402\b|usage limit reached/iu;

const antigravityQuotaDetail = (error: unknown): string => {
  const { message, data } = (error ?? {}) as { message?: unknown; data?: unknown };
  const detail = data === undefined ? "" : typeof data === "string" ? data : JSON.stringify(data);
  return `${String(message ?? "")} ${detail}`;
};

export const isAntigravityUsageLimit = (error: unknown): boolean => ANTIGRAVITY_USAGE_LIMIT_TEXT.test(antigravityQuotaDetail(error));

export const isAntigravityModelQuota = (error: unknown): boolean =>
  /\bquota (?:on|for) (?:this model|(?:the )?model\b)|\b(?:per[- ]model|model(?:'s)?) quota\b/iu.test(antigravityQuotaDetail(error));

export const askAntigravityCli = async (
  executable: string,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AntigravityCliAnswer> => {
  const { replies, problem } = await callAntigravityAcp(
    executable,
    home,
    [
      { method: "initialize", params: ACP_INITIALIZE },
      { method: "session/list", params: { cwd: home } },
    ],
    env,
  );
  const [initialized, listed] = replies;
  if (!initialized || !listed) return { ok: false, problem: problem ?? "didn't answer Stella." };
  if (initialized.error) return { ok: false, problem: `refused Stella: ${String(initialized.error.message ?? "")}` };
  const capabilities = initialized.result?.agentCapabilities;
  const usable = Boolean(capabilities?.sessionCapabilities?.resume);
  if (!listed.error) return { ok: true, signedIn: true, usable };
  if (isAntigravityAuthRequired(listed.error)) return { ok: true, signedIn: false, usable };
  return { ok: false, problem: `answered Stella with "${String(listed.error.message ?? "an error")}".` };
};

type SignInRecord = {
  signedIn: boolean;
  at: number;
  signedOutAt?: number;
  /** Who said it signed out: the person (Sign out, or another account) or Stella's own check of agy. */
  signedOutBy?: "user" | "check";
};

export const antigravitySignInRecordFile = (home: string): string => path.join(home, "stella-sign-in.json");

const readRecord = (home: string): SignInRecord | undefined => {
  try {
    const parsed = JSON.parse(readFileSync(antigravitySignInRecordFile(home), "utf8")) as SignInRecord;
    return typeof parsed?.signedIn === "boolean" && typeof parsed.at === "number" ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export const writeAntigravityJson = (file: string, value: unknown): void => {
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    console.warn("[antigravity-cli] couldn't write", { file: path.basename(file), error: error instanceof Error ? error.message : String(error) });
  }
};

const versionFile = (home: string): string => path.join(home, "stella-cli-version.json");

// Only a public CLI release number, never a build string, path, plan or account identifier.
export const noteAntigravityVersion = (home: string, result: unknown): void => {
  const version = (result as { agentInfo?: { version?: unknown } } | undefined)?.agentInfo?.version;
  const release = typeof version === "string" ? /^v?(\d{1,2}\.\d{1,3}\.\d{1,4})(?:[-+].*)?$/u.exec(version)?.[1] : undefined;
  writeAntigravityJson(versionFile(home), release ?? null);
};

export const knownAntigravityVersion = (home: string): string | undefined => {
  try {
    const release: unknown = JSON.parse(readFileSync(versionFile(home), "utf8"));
    return typeof release === "string" ? release : undefined;
  } catch {
    return undefined;
  }
};

const writeRecord = (home: string, record: SignInRecord): void => writeAntigravityJson(antigravitySignInRecordFile(home), record);

type ModelsRecord = {
  models: string[];
  told: string[];
};

const modelsFile = (home: string): string => path.join(home, "stella-models.json");

const readModels = (home: string): ModelsRecord => {
  try {
    const parsed = JSON.parse(readFileSync(modelsFile(home), "utf8")) as Partial<ModelsRecord>;
    return {
      models: antigravityReportedOf(parsed?.models),
      told: Array.isArray(parsed?.told) ? parsed.told.filter((id): id is string => typeof id === "string") : [],
    };
  } catch {
    return { models: [], told: [] };
  }
};

/** The models this sign-in can run: what Antigravity last listed, as its plan allows (Hydrogen only on Free and AI Plus). */
export const knownAntigravityModels = (home: string): string[] => {
  const listed = readModels(home).models;
  const plan = knownAntigravityPlan(home);
  return listed.length > 0 || plan ? antigravityPlanModels(listed, plan) : listed;
};

type PlanRecord = { tier?: string; name?: string; at: number; asked?: number };

const planFile = (home: string): string => path.join(home, "stella-plan.json");

const readPlan = (home: string): PlanRecord | undefined => {
  try {
    const parsed = JSON.parse(readFileSync(planFile(home), "utf8")) as PlanRecord;
    return typeof parsed?.at === "number" ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/** The Google plan id (`paidTier.id`, e.g. `g1-ultra-tier`) Antigravity reported for the account signed in now. */
export const knownAntigravityTier = (home: string): string | undefined => {
  const plan = readPlan(home);
  return plan?.tier && plan.at >= antigravityAccountEpoch(home) && savedAgeMs(plan.at) < TIER_TRUSTED_MS ? plan.tier : undefined;
};

/**
 * The plan Antigravity last reported for the account signed in now, however long ago: what it includes decides the
 * models Stella offers and runs, and every session Stella opens reports it again (a change of plan shows up at once).
 */
export const knownAntigravityPlan = (home: string): AntigravityPlan | undefined => {
  const plan = readPlan(home);
  return plan?.tier && plan.at >= antigravityAccountEpoch(home) ? { tier: plan.tier, ...(plan.name ? { name: plan.name } : {}) } : undefined;
};

/** The plan a session/new, resume or load answer carries, if any. */
export const antigravityPlanOf = (result: unknown): AntigravityPlan | undefined => {
  const tier = (result as { _meta?: { antigravity?: { tier?: { id?: unknown; name?: unknown } } } } | undefined)?._meta?.antigravity?.tier;
  if (typeof tier?.id !== "string" || !tier.id) return undefined;
  return { tier: tier.id, ...(typeof tier.name === "string" && tier.name ? { name: tier.name } : {}) };
};

/**
 * Notes the plan Antigravity reports with a session (`_meta.antigravity.tier` of session/new, resume or load); a
 * session opened before `since` is dropped when the account signed out after it started.
 */
export const noteAntigravityTier = (home: string, result: unknown, since?: number): void => {
  if (since !== undefined && antigravitySignedOutSince(home, since)) return;
  const plan = antigravityPlanOf(result);
  if (!plan?.tier) return;
  const last = readPlan(home);
  if (last?.tier === plan.tier && last.at >= antigravityAccountEpoch(home) && savedAgeMs(last.at) < TIER_NOTED_MS) return;
  writeAntigravityJson(planFile(home), { tier: plan.tier, ...(plan.name ? { name: plan.name } : {}), at: Date.now() });
};

const antigravityTierDue = (home: string): boolean => {
  const last = readPlan(home);
  if (last && last.at >= antigravityAccountEpoch(home) && savedAgeMs(last.at) < TIER_REFRESH_MS) return false;
  return !(last?.asked !== undefined && last.asked >= antigravityAccountEpoch(home) && savedAgeMs(last.asked) < TIER_RETRY_MS);
};

/**
 * Asks Antigravity for the plan of this sign-in when it isn't known or was last heard a day ago: it reports it only
 * with a session, so this opens one and closes it, as the CLI does at its own start.
 */
const askAntigravityTier = async (executable: string, home: string): Promise<void> => {
  if (!antigravityTierDue(home)) return;
  const started = Date.now();
  const last = readPlan(home);
  writeAntigravityJson(planFile(home), { ...(last ?? {}), at: last?.at ?? 0, asked: started });
  const { replies, problem } = await callAntigravityAcp(executable, home, [
    { method: "initialize", params: ACP_INITIALIZE },
    { method: "session/new", params: { cwd: home, mcpServers: [] } },
    {
      method: "session/close",
      params: (earlier: readonly AcpReply[]) => ({ sessionId: earlier[1]?.result?.sessionId ?? "" }),
    },
  ]);
  const opened = replies[1]?.result;
  if (!opened) {
    if (problem) console.warn("[antigravity-cli] couldn't read the plan", { problem });
    return;
  }
  if (antigravitySignedOutSince(home, started)) return;
  noteAntigravityTier(home, opened, started);
  const listed = (opened as { models?: { availableModels?: unknown } }).models?.availableModels;
  if (Array.isArray(listed)) noteAntigravityModels(home, listed.map((model) => String((model as { modelId?: unknown })?.modelId ?? "")).filter(Boolean));
  if (!knownAntigravityTier(home)) writeAntigravityJson(planFile(home), { at: Date.now() });
};

const planAsks = new Map<string, Promise<void>>();
const askPlanOnce = (binary: string, home: string): Promise<void> => {
  let running = planAsks.get(home);
  if (!running) {
    running = askAntigravityTier(binary, home).catch(() => undefined).finally(() => planAsks.delete(home));
    planAsks.set(home, running);
  }
  return running;
};

/**
 * Waits (up to `withinMs`) for the plan of a signed-in Antigravity when it isn't known yet for this sign-in, so the
 * first model Stella picks for a new sign-in already follows its plan.
 */
export const settleAntigravityPlan = async (home: string, executable: () => Promise<string | undefined>, withinMs = 15_000): Promise<void> => {
  if (knownAntigravityPlan(home) || !knownAntigravitySignIn(home) || !antigravityTierDue(home)) return;
  const binary = await executable();
  if (!binary) return;
  await new Promise<void>((resolve) => {
    const stop = forkTimeoutFiber(withinMs, resolve);
    void askPlanOnce(binary, home).finally(() => {
      stop();
      resolve();
    });
  });
};

/** Rechecks the plan of a signed-in Antigravity in the background when it is due. */
export const revalidateAntigravityTier = (home: string, executable: () => Promise<string | undefined>): void => {
  if (asking.has(home) || !knownAntigravitySignIn(home) || !antigravityTierDue(home)) return;
  void (async () => {
    const binary = await executable();
    if (binary) await askPlanOnce(binary, home);
  })().catch(() => undefined);
};
export const noteAntigravityModels = (home: string, reported: readonly string[]): void => {
  const models = antigravityReportedOf(reported);
  const last = readModels(home);
  if (models.length === 0 || models.join() === last.models.join()) return;
  writeAntigravityJson(modelsFile(home), { ...last, models });
};

export const claimAntigravityRemovalNotice = (home: string, model: string): boolean => {
  const last = readModels(home);
  if (last.told.includes(model)) return false;
  writeAntigravityJson(modelsFile(home), { ...last, told: [...last.told, model].slice(-50) });
  return true;
};

/** Where `agy` before 1.5.16, and later ones off macOS, keep a sign-in: the only trace of one made before Stella kept a record. */
export const antigravityTokenFile = (home: string): string => path.join(home, ANTIGRAVITY_APP_DATA_DIR, "antigravity-oauth-token");

/**
 * The signed-in Google login as plan readings name it. Where `agy` keeps the sign-in in a keychain its email can't
 * be read, so the profile stands for it until the next sign-out.
 */
export const antigravityPlanAccount = async (home: string): Promise<string | undefined> => {
  const profile = path.join(home, ANTIGRAVITY_APP_DATA_DIR);
  const login = await readFile(antigravityTokenFile(home), "utf8")
    .then((text) => (JSON.parse(text) as { id_token_email?: string }).id_token_email)
    .catch(() => undefined);
  if (login) return planAccountKey("gemini", login);
  const installation = (await readFile(path.join(profile, "installation_id"), "utf8").catch(() => "")).trim();
  return installation ? planAccountKey("gemini", `${installation}:${antigravityAccountEpoch(home)}`) : undefined;
};

export const knownAntigravitySignIn = (home: string): boolean =>
  isAntigravityStandIn() || (readRecord(home)?.signedIn ?? existsSync(antigravityTokenFile(home)));

export const noteAntigravitySignIn = (home: string, signedIn: boolean): void => {
  const last = readRecord(home);
  if (last?.signedIn === signedIn && savedAgeMs(last.at) < 10_000) return;
  const signedOut = !signedIn && last?.signedIn;
  const signedOutAt = signedOut ? Date.now() : last?.signedOutAt;
  const signedOutBy = signedOut ? "check" : last?.signedOutBy;
  writeRecord(home, { signedIn, at: Date.now(), ...(signedOutAt ? { signedOutAt } : {}), ...(signedOutAt && signedOutBy ? { signedOutBy } : {}) });
};

export const noteAntigravitySignedOut = (home: string): void => {
  writeRecord(home, { signedIn: false, at: Date.now(), signedOutAt: Date.now(), signedOutBy: "user" });
  const last = readModels(home);
  if (last.models.length > 0) writeAntigravityJson(modelsFile(home), { ...last, models: [] });
};

export const antigravityAccountEpoch = (home: string): number => readRecord(home)?.signedOutAt ?? 0;

export const antigravitySignedOutSince = (home: string, since: number): boolean => {
  const at = antigravityAccountEpoch(home);
  return at >= since && Number.isFinite(savedAgeMs(at));
};

/**
 * The person signed this computer out of Gemini (or into another account) since `since`. Running sessions end
 * only for this: Stella's own check saying "signed out" leaves them running, since a check can be wrong (agy cut
 * short on a computer too busy to answer) and a session that really lost its sign-in fails by itself.
 */
export const antigravitySignedOutByUserSince = (home: string, since: number): boolean =>
  antigravitySignedOutSince(home, since) && readRecord(home)?.signedOutBy === "user";

/** A check that says "signed out" after a sign-in counts once it says so twice, this far apart at least. */
const SIGN_OUT_RECHECK_MS = 20_000;
/** A first "signed out" older than this is forgotten. */
const SIGN_OUT_STRIKE_TTL_MS = 10 * 60_000;
const signOutStrikes = new Map<string, number>();

const asking = new Map<string, Promise<boolean>>();

/**
 * Asks agy whether this computer is signed in and keeps the answer. Going from signed in to signed out takes two
 * answers: a first "signed out" from a check alone only schedules a second check a little later (`confirmed` says
 * a live session was just refused for its sign-in, which is the first).
 */
export const refreshAntigravitySignIn = (
  home: string,
  executable: () => Promise<string | undefined>,
  options: { confirmed?: boolean } = {},
): Promise<boolean> => {
  const running = asking.get(home);
  if (running) return running;
  const ask = (async () => {
    const binary = await executable();
    if (!binary) return knownAntigravitySignIn(home);
    const started = Date.now();
    const answer = await askAntigravityCli(binary, home);
    if (!answer.ok) {
      console.warn("[antigravity-cli] couldn't check the sign-in", { problem: answer.problem });
      return knownAntigravitySignIn(home);
    }
    if (antigravitySignedOutSince(home, started)) return false;
    if (answer.signedIn) signOutStrikes.delete(home);
    else if (!options.confirmed && readRecord(home)?.signedIn) {
      const first = signOutStrikes.get(home);
      const now = Date.now();
      if (first === undefined || now - first > SIGN_OUT_STRIKE_TTL_MS) {
        signOutStrikes.set(home, now);
        console.warn("[antigravity-cli] a check said signed out; checking again before believing it");
        forkTimeoutFiber(SIGN_OUT_RECHECK_MS, () => void refreshAntigravitySignIn(home, executable).catch(() => undefined));
        return true;
      }
      if (now - first < SIGN_OUT_RECHECK_MS) return true;
    }
    signOutStrikes.delete(home);
    noteAntigravitySignIn(home, answer.signedIn);
    if (answer.signedIn) void askPlanOnce(binary, home);
    return answer.signedIn;
  })().finally(() => asking.delete(home));
  asking.set(home, ask);
  return ask;
};

export const currentAntigravitySignIn = async (home: string, executable: () => Promise<string | undefined>): Promise<boolean> => {
  const record = readRecord(home);
  if (record?.signedIn) {
    if (savedAgeMs(record.at) >= SIGNED_IN_FRESH_MS) {
      void refreshAntigravitySignIn(home, executable).catch(() => undefined);
    }
    return true;
  }
  if (record && savedAgeMs(record.at) < SIGNED_OUT_FRESH_MS) return false;
  return await refreshAntigravitySignIn(home, executable);
};
