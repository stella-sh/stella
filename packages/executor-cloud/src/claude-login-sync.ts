import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, chown, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import * as Effect from "effect/Effect";
import { CLAUDE_PROFILE_FRESH_MS } from "@stella/contracts/claude-plan";
import { CLOUD_CLAUDE_ACCOUNTS_ROOT } from "@stella/contracts/cloud-native-state";
import { resolveExternalCliPath } from "@stella/node-shared/integrations/external-cli-resolution.js";
import { prepareCloudClaudeCli } from "./claude-cli.js";
import {
  CLOUD_CLAUDE_LOGIN_BROKER_PATH,
  CLOUD_CLAUDE_LOGIN_RENEW_BEFORE_MS,
  claudeAccessExpiry,
  claudeCredentialsOf,
  claudeUseCopy,
  parseCloudClaudeLoginAnswer,
  type CloudClaudeLoginAnswer,
  type CloudClaudeLoginRequest,
  type CloudClaudeTurnProfile,
} from "./claude-login-protocol.js";
import { CLOUD_HOST_STATE, CLOUD_TOOL_PROCESS_IDENTITY } from "./cloud-process-isolation.js";
import { markTurnStep } from "./turn-timing.js";

export type CloudClaudeLoginPost = (route: string, body: unknown) => Promise<Response>;

export type CloudClaudeLoginSync = {
  profile?: CloudClaudeTurnProfile;
  /** Counts the copies of the login this container has put in place for Claude Code. */
  copies(): number;
  /**
   * Anthropic refused the access token a Claude Code run started on (`ran`: `copies()` at its start). Anthropic
   * revokes the old access token the moment a login is renewed, so when another container renews it, the runs here
   * are refused until they get the new copy, and Claude Code gives up within seconds. Puts the working copy in
   * place, waiting for a renewal under way or renewing the login itself when the store has nothing newer. False:
   * the login itself is refused.
   */
  recover(ran: number): Promise<boolean>;
  close(): Promise<void>;
};

const RENEW_ROOT = path.join(CLOUD_HOST_STATE, "claude-renew");
const CHECK_EVERY_MS = 15_000;
const WAIT_FOR_RENEWAL_MS = 100_000;
const RETRY_AFTER_FAILURE_MS = 30_000;
const RENEW_RUN_TIMEOUT_MS = 75_000;
const COMMIT_ATTEMPTS = 6;
const WAIT_FOR_STORE_MS = 120_000;
const STORE_RETRY_FIRST_MS = 1_000;
const STORE_RETRY_MAX_MS = 5_000;

const sleep = (ms: number): Promise<void> => Effect.runPromise(Effect.sleep(ms));

const note = (event: string, fields: Record<string, unknown> = {}): void => {
  console.error(JSON.stringify({ event: `cloud_claude_login_${event}`, ...fields }));
};

type Asked = CloudClaudeLoginAnswer & { final?: true };

const ask = async (
  post: CloudClaudeLoginPost,
  turnId: string,
  request: CloudClaudeLoginRequest,
  includeProfile?: boolean,
): Promise<Asked> => {
  try {
    const response = await post(CLOUD_CLAUDE_LOGIN_BROKER_PATH, { ...request, turnId, ...(includeProfile ? { includeProfile: true } : {}) });
    const answer = parseCloudClaudeLoginAnswer(await response.json().catch(() => null));
    const final =
      response.ok ||
      (response.status >= 400 && response.status < 500 && ![404, 408, 429].includes(response.status));
    if (answer) return !answer.ok && final ? { ...answer, final: true } : answer;
    return {
      ok: false,
      reason: "unavailable",
      message: `The Claude sign-in answer was unreadable (${response.status}).`,
      ...(final ? { final: true as const } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      reason: "unavailable",
      message: error instanceof Error ? error.message : String(error),
    };
  }
};

const passing = (answer: Asked): boolean =>
  !answer.ok && answer.reason === "unavailable" && answer.final !== true;

const storeBackoff = (attempt: number): number =>
  Math.min(STORE_RETRY_FIRST_MS * 2 ** attempt, STORE_RETRY_MAX_MS);

const realDirectory = async (directory: string): Promise<void> => {
  const found = await lstat(directory).catch(() => null);
  if (found && !found.isDirectory()) await rm(directory, { force: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
};

const writeCredentialsFile = async (directory: string, file: string): Promise<boolean> => {
  await mkdir(CLOUD_CLAUDE_ACCOUNTS_ROOT, { recursive: true, mode: 0o700 });
  await realDirectory(directory);
  const target = path.join(directory, ".credentials.json");
  if ((await readFile(target, "utf8").catch(() => null)) === file) return false;
  const temp = path.join(directory, `.credentials.json.stella-${process.pid}`);
  await rm(temp, { force: true });
  await writeFile(temp, file, { mode: 0o600, flag: "wx" });
  await chown(temp, CLOUD_TOOL_PROCESS_IDENTITY.uid, CLOUD_TOOL_PROCESS_IDENTITY.gid);
  await rename(temp, target);
  return true;
};

const dropRefreshTokens = async (): Promise<void> => {
  const entries = await readdir(CLOUD_CLAUDE_ACCOUNTS_ROOT, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(CLOUD_CLAUDE_ACCOUNTS_ROOT, entry.name);
    const text = await readFile(path.join(directory, ".credentials.json"), "utf8").catch(() => null);
    const parsed = text ? claudeCredentialsOf(text) : null;
    if (!text || !parsed || !("refreshToken" in parsed.oauth)) continue;
    const use = claudeUseCopy(text);
    if (use) await writeCredentialsFile(directory, use);
    markTurnStep("claudeLoginRefreshTokenDropped");
  }
};

const loginState = (credentials: string): string | null => {
  const oauth = claudeCredentialsOf(credentials)?.oauth;
  if (!oauth) return null;
  return createHash("sha256")
    .update(JSON.stringify([oauth.accessToken, oauth.refreshToken ?? null, oauth.loginEnded ?? null]))
    .digest("hex");
};

/**
 * A process by pid and start time, so a pid reused later (or in a container
 * restored from a snapshot) never reads as the process that once had it.
 */
const processIdentity = async (pid: number | undefined): Promise<string | null> => {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
  const fields = stat?.slice(stat.lastIndexOf(")") + 2).split(" ");
  const startedAt = fields?.[19];
  return startedAt && /^\d+$/u.test(startedAt) ? `${pid}:${startedAt}` : null;
};

const running = async (identity: string | undefined): Promise<boolean> =>
  identity !== undefined && (await processIdentity(Number(identity.split(":")[0]))) === identity;

type PendingRenewal = {
  key: string;
  lease: string;
  given: string;
  executor: string | null;
  claude?: string;
};

const PENDING_FILE = "pending.json";
const LEASE_FOLDER = /^[0-9a-f]{32}$/u;
const STAGING_PREFIX = ".new-";
const STALE_STAGING_MS = 10 * 60_000;
const WAIT_FOR_LEFTOVER_MS = RENEW_RUN_TIMEOUT_MS + 15_000;

const readPending = async (directory: string): Promise<PendingRenewal | null> => {
  try {
    const value = JSON.parse(await readFile(path.join(directory, PENDING_FILE), "utf8")) as PendingRenewal;
    return typeof value.key === "string" &&
      typeof value.lease === "string" &&
      LEASE_FOLDER.test(value.lease) &&
      typeof value.given === "string"
      ? value
      : null;
  } catch {
    return null;
  }
};

const writePending = async (directory: string, pending: PendingRenewal): Promise<void> => {
  const temp = path.join(directory, `${PENDING_FILE}.tmp`);
  await writeFile(temp, JSON.stringify(pending), { mode: 0o600 });
  await rename(temp, path.join(directory, PENDING_FILE));
};

const renewRoot = async (): Promise<void> => {
  await mkdir(RENEW_ROOT, { recursive: true, mode: 0o700 });
  await chmod(RENEW_ROOT, 0o700);
};

const stageRenewal = async (key: string, lease: string, credentials: string): Promise<string> => {
  await renewRoot();
  const staging = await mkdtemp(path.join(RENEW_ROOT, STAGING_PREFIX));
  await writeFile(path.join(staging, ".credentials.json"), credentials, { mode: 0o600, flag: "wx" });
  await writePending(staging, {
    key,
    lease,
    given: loginState(credentials) ?? "",
    executor: await processIdentity(process.pid),
  });
  const directory = path.join(RENEW_ROOT, lease);
  await rename(staging, directory);
  return directory;
};

/** True: Claude Code got an answer, so the login works. */
const renewWithClaudeCode = async (directory: string, pending: PendingRenewal): Promise<boolean> => {
  await prepareCloudClaudeCli();
  const child = spawn(
    "sh",
    [
      "-c",
      'read -r go && exec "$@" </dev/null',
      "sh",
      "timeout",
      "-k",
      "5",
      `${Math.ceil(RENEW_RUN_TIMEOUT_MS / 1_000)}s`,
      resolveExternalCliPath("claude"),
      "-p",
      "--model",
      "haiku",
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--system-prompt",
      "Reply with OK.",
      "OK",
    ],
    {
      cwd: directory,
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: directory,
        CLAUDE_CONFIG_DIR: path.join(directory, "config"),
        CLAUDE_SECURESTORAGE_CONFIG_DIR: directory,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        DISABLE_AUTOUPDATER: "1",
        NO_COLOR: "1",
        TMPDIR: directory,
      },
    },
  );
  const exited = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  });
  child.stdin?.on("error", () => undefined);
  try {
    const claude = await processIdentity(child.pid);
    if (!claude) throw new Error("The renewing Claude Code didn't start.");
    await writePending(directory, { ...pending, claude });
  } catch (error) {
    child.stdin?.end();
    await exited;
    throw error;
  }
  child.stdin?.end("go\n");
  const exitCode = await exited;
  note("renew_run", { exitCode });
  return exitCode === 0;
};

const unavailableText =
  "Stella couldn't renew your cloud Claude sign-in just now, so this turn didn't start. Try again in a minute.";

type Ask = (request: CloudClaudeLoginRequest) => Promise<Asked>;

type Settled =
  | { kind: "committed"; answer: { version: number; file: string; expiresAt: number | null } }
  | { kind: "settled" }
  | { kind: "kept"; credentials: string };

const settleRenewal = async (post: Ask, directory: string, pending: PendingRenewal): Promise<Settled> => {
  const credentials = await readFile(path.join(directory, ".credentials.json"), "utf8").catch(() => null);
  const state = credentials ? loginState(credentials) : null;
  if (!credentials || state === null || state === pending.given) {
    if (credentials) markTurnStep("claudeLoginRenewUnchanged");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!passing(await post({ action: "release", key: pending.key, lease: pending.lease }))) break;
      await sleep(storeBackoff(attempt));
    }
    await rm(directory, { recursive: true, force: true });
    return { kind: "settled" };
  }
  const committed = await post({ action: "commit", key: pending.key, lease: pending.lease, credentials });
  if (committed.ok && "file" in committed) {
    await rm(directory, { recursive: true, force: true });
    return { kind: "committed", answer: committed };
  }
  if (!committed.ok && (committed.reason === "lost" || committed.reason === "ended")) {
    await rm(directory, { recursive: true, force: true });
    note("commit_refused", { reason: committed.reason });
    markTurnStep("claudeLoginCommitRefused");
    return { kind: "settled" };
  }
  return { kind: "kept", credentials };
};

const ownRenewals = new Set<string>();

const settleLeftovers = async (
  post: Ask,
  waitFor: string,
): Promise<{ answer?: Extract<Settled, { kind: "committed" }>["answer"]; kept?: string; left: boolean }> => {
  const entries = await readdir(RENEW_ROOT, { withFileTypes: true }).catch(() => []);
  const self = await processIdentity(process.pid);
  let answer: Extract<Settled, { kind: "committed" }>["answer"] | undefined;
  let kept: string | undefined;
  let left = false;
  for (const entry of entries) {
    const directory = path.join(RENEW_ROOT, entry.name);
    if (!entry.isDirectory()) {
      await rm(directory, { force: true });
      continue;
    }
    if (entry.name.startsWith(STAGING_PREFIX)) {
      const found = await stat(directory).catch(() => null);
      if (found && Date.now() - found.mtimeMs > STALE_STAGING_MS) await rm(directory, { recursive: true, force: true });
      continue;
    }
    if (ownRenewals.has(directory)) continue;
    const pending = LEASE_FOLDER.test(entry.name) ? await readPending(directory) : null;
    if (!pending) {
      await rm(directory, { recursive: true, force: true });
      continue;
    }
    const busy = async () => {
      if (pending.executor !== null && pending.executor !== self && (await running(pending.executor))) return true;
      const current = await readPending(directory);
      return current !== null && (await running(current.claude));
    };
    if (await busy()) {
      if (pending.key !== waitFor) {
        left = true;
        continue;
      }
      // This login's renewal is still in another turn's hands (or its Claude
      // Code is still writing). Renewing the stored copy meanwhile would spend
      // a refresh token Anthropic may already have replaced, so wait for it,
      // and past the wait leave it for a later check rather than settle it
      // under a writer.
      markTurnStep("claudeLoginLeftoverWait");
      const until = Date.now() + WAIT_FOR_LEFTOVER_MS;
      while (Date.now() < until && (await busy())) await sleep(500);
      if (await busy()) {
        left = true;
        continue;
      }
    }
    if (!(await readPending(directory))) continue;
    const settled = await settleRenewal(post, directory, pending);
    note("leftover", { key: pending.key.slice(0, 8), outcome: settled.kind });
    if (settled.kind === "kept") {
      left = true;
      if (pending.key === waitFor) kept = settled.credentials;
      continue;
    }
    if (settled.kind === "committed") {
      markTurnStep("claudeLoginLeftoverCommitted");
      if (pending.key === waitFor && (!answer || settled.answer.version > answer.version)) answer = settled.answer;
    }
  }
  return { ...(answer ? { answer } : {}), ...(kept ? { kept } : {}), left };
};

export const openCloudClaudeLoginSync = async (options: {
  key: string;
  turnId: string;
  post: CloudClaudeLoginPost;
  includeProfile?: boolean;
}): Promise<CloudClaudeLoginSync> => {
  const { key, turnId } = options;
  let profile: CloudClaudeTurnProfile | undefined;
  const post: Ask = async (request) => {
    const wantsProfile = options.includeProfile && request.key === key && (profile?.profileAt ?? 0) + CLAUDE_PROFILE_FRESH_MS <= Date.now();
    const answer = await ask(options.post, turnId, request, wantsProfile);
    if (request.key === key && answer.ok && "file" in answer && answer.profile) profile = answer.profile;
    return answer;
  };
  const directory = path.join(CLOUD_CLAUDE_ACCOUNTS_ROOT, key);
  await dropRefreshTokens();
  const startedAt = Date.now();
  let first = await post({ action: "use", key });
  for (let attempt = 0; passing(first) && Date.now() - startedAt < WAIT_FOR_STORE_MS; attempt += 1) {
    if (attempt === 0) {
      markTurnStep("claudeLoginUseRetry");
      note("use_retry", { message: first.ok ? "" : first.message.slice(0, 300) });
    }
    await sleep(storeBackoff(attempt));
    first = await post({ action: "use", key });
  }
  if (first.ok && Date.now() - startedAt >= STORE_RETRY_FIRST_MS) {
    markTurnStep("claudeLoginUseRecovered");
    note("use_recovered", { waitedMs: Date.now() - startedAt });
  }
  const leftovers = await settleLeftovers(post, key);
  if (leftovers.answer) first = { ok: true, ...leftovers.answer };
  if (!first.ok) {
    if (first.reason === "missing" || first.reason === "ended") {
      await rm(path.join(directory, ".credentials.json"), { force: true });
      markTurnStep("claudeLoginEnded");
      return { copies: () => 0, recover: async () => false, close: async () => undefined };
    }
    note("use_failed", { reason: first.reason, message: first.message.slice(0, 300) });
    markTurnStep("claudeLoginUnavailable");
    throw new Error(unavailableText);
  }
  if (!("file" in first)) throw new Error(unavailableText);
  let version = first.version;
  let expiresAt = first.expiresAt;
  let copies = 0;
  const putCopy = async (file: string): Promise<void> => {
    if (!(await writeCredentialsFile(directory, file))) return;
    copies += 1;
    markTurnStep("claudeLoginCopied");
  };
  await putCopy(first.file);
  let closed = false;
  let retryAt = 0;
  let unsettled = leftovers.left;
  let settleAt = 0;
  let inflight: Promise<void> | undefined;

  const due = () =>
    expiresAt !== null && expiresAt - Date.now() <= CLOUD_CLAUDE_LOGIN_RENEW_BEFORE_MS && Date.now() >= retryAt;

  const take = async (answer: { version: number; file: string; expiresAt: number | null }) => {
    if (answer.version < version) return;
    version = answer.version;
    expiresAt = answer.expiresAt;
    await putCopy(answer.file);
  };

  const keepUsing = async (credentials: string) => {
    const use = claudeUseCopy(credentials);
    const renewedTo = claudeAccessExpiry(credentials);
    if (!use || renewedTo === null || (expiresAt !== null && renewedTo <= expiresAt)) return;
    expiresAt = renewedTo;
    await putCopy(use);
    markTurnStep("claudeLoginCommitPending");
  };
  if (leftovers.kept) await keepUsing(leftovers.kept);

  const settleLater = (): void => {
    unsettled = true;
    settleAt = Date.now() + CHECK_EVERY_MS;
  };

  const handIn = async (): Promise<void> => {
    const found = await settleLeftovers(post, key);
    if (found.answer) await take(found.answer);
    if (found.kept) await keepUsing(found.kept);
    if (found.left) settleLater();
    else unsettled = false;
  };

  const renewHolding = async (grant: { lease: string; credentials: string }): Promise<boolean> => {
    markTurnStep("claudeLoginRenewing");
    let renewal: string | undefined;
    let answered = false;
    try {
      renewal = await stageRenewal(key, grant.lease, grant.credentials);
      ownRenewals.add(renewal);
      const pending = (await readPending(renewal))!;
      answered = await renewWithClaudeCode(renewal, pending).catch((error: unknown) => {
        note("renew_run_failed", { message: error instanceof Error ? error.message : String(error) });
        return false;
      });
      for (let attempt = 0; ; attempt += 1) {
        const settled = await settleRenewal(post, renewal, pending);
        if (settled.kind === "committed") {
          await take(settled.answer);
          markTurnStep("claudeLoginRenewed");
          return true;
        }
        if (settled.kind === "settled") break;
        if (attempt + 1 >= COMMIT_ATTEMPTS || closed) {
          note("commit_pending", {});
          await keepUsing(settled.credentials);
          settleLater();
          return answered;
        }
        await sleep(storeBackoff(attempt + 1));
      }
    } catch (error) {
      note("renew_setup_failed", { message: error instanceof Error ? error.message : String(error) });
      if (!renewal) {
        await post({ action: "release", key, lease: grant.lease });
      }
    } finally {
      if (renewal) ownRenewals.delete(renewal);
    }
    retryAt = Date.now() + RETRY_AFTER_FAILURE_MS;
    return answered;
  };

  /** True: the login works, whether or not this renewed it. */
  const renew = async (refused = false): Promise<boolean> => {
    if (unsettled) {
      const before = copies;
      await handIn();
      if (refused ? copies > before : !due()) return true;
    }
    const until = Date.now() + WAIT_FOR_RENEWAL_MS;
    let waited = false;
    let storeAttempt = 0;
    for (;;) {
      const answer = await post({ action: "lease", key, seen: version });
      if (answer.ok && "file" in answer) {
        await take(answer);
        if (waited) markTurnStep("claudeLoginRenewedElsewhere");
        return true;
      }
      if (answer.ok && "lease" in answer) {
        return await renewHolding(answer);
      }
      if (!answer.ok && answer.reason === "busy" && !closed && Date.now() < until) {
        if (!waited) markTurnStep("claudeLoginRenewWait");
        waited = true;
        await sleep(Math.min(answer.retryMs ?? 2_000, 5_000));
        continue;
      }
      if (passing(answer) && !closed && Date.now() < until) {
        if (storeAttempt === 0) markTurnStep("claudeLoginLeaseRetry");
        await sleep(storeBackoff(storeAttempt));
        storeAttempt += 1;
        continue;
      }
      if (!answer.ok) {
        note("lease_failed", { reason: answer.reason, message: answer.message.slice(0, 300) });
        markTurnStep("claudeLoginUnavailable");
      }
      retryAt = Date.now() + RETRY_AFTER_FAILURE_MS;
      return false;
    }
  };

  if (due()) {
    await renew();
    if (expiresAt !== null && expiresAt <= Date.now()) throw new Error(unavailableText);
  }
  const watch = Effect.runFork(
    Effect.forever(
      Effect.sleep(CHECK_EVERY_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (closed || inflight) return;
            const work: (() => Promise<unknown>) | null = unsettled && Date.now() >= settleAt ? handIn : due() ? renew : null;
            if (!work) return;
            inflight = work()
              .then(() => undefined)
              .catch((error: unknown) => {
                note("renew_failed", { message: error instanceof Error ? error.message : String(error) });
              })
              .finally(() => {
                inflight = undefined;
              });
          }),
        ),
      ),
    ),
  );
  return {
    ...(profile ? { profile } : {}),
    copies: () => copies,
    recover: async (ran) => {
      await inflight;
      if (copies > ran) return true;
      markTurnStep("claudeLoginRefused");
      const work = renew(true).catch((error: unknown) => {
        note("recover_failed", { message: error instanceof Error ? error.message : String(error) });
        return false;
      });
      inflight = work.then(() => undefined).finally(() => {
        inflight = undefined;
      });
      const works = await work;
      note("recovered", { works, newCopy: copies > ran });
      return works || copies > ran;
    },
    close: async () => {
      closed = true;
      watch.interruptUnsafe();
      await inflight;
    },
  };
};
