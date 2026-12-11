import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, chown, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import * as Effect from "effect/Effect";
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
} from "./claude-login-protocol.js";
import { CLOUD_HOST_STATE, CLOUD_TOOL_PROCESS_IDENTITY } from "./cloud-process-isolation.js";
import { markTurnStep } from "./turn-timing.js";

export type CloudClaudeLoginPost = (route: string, body: unknown) => Promise<Response>;

export type CloudClaudeLoginSync = { close(): Promise<void> };

const RENEW_ROOT = path.join(CLOUD_HOST_STATE, "claude-renew");
const CHECK_EVERY_MS = 15_000;
const WAIT_FOR_RENEWAL_MS = 100_000;
const RETRY_AFTER_FAILURE_MS = 30_000;
const RENEW_RUN_TIMEOUT_MS = 75_000;
const COMMIT_ATTEMPTS = 6;
/**
 * How long a turn keeps asking for its login while the owner's store can't
 * answer yet (a deploy still reaching it, a restart, a first import of an
 * older backup) before it gives up and says so.
 */
const WAIT_FOR_STORE_MS = 120_000;
const STORE_RETRY_FIRST_MS = 1_000;
const STORE_RETRY_MAX_MS = 5_000;

const sleep = (ms: number): Promise<void> => Effect.runPromise(Effect.sleep(ms));

const note = (event: string, fields: Record<string, unknown> = {}): void => {
  console.error(JSON.stringify({ event: `cloud_claude_login_${event}`, ...fields }));
};

/**
 * `final` marks a refusal asking again can't change: the store's own answer
 * (it read the login and refused) or a request the broker or store turned
 * away for good. Only a store that couldn't be reached or couldn't answer yet
 * is worth asking again.
 */
type Asked = CloudClaudeLoginAnswer & { final?: true };

const ask = async (
  post: CloudClaudeLoginPost,
  turnId: string,
  request: CloudClaudeLoginRequest,
): Promise<Asked> => {
  try {
    const response = await post(CLOUD_CLAUDE_LOGIN_BROKER_PATH, { ...request, turnId });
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

/** The store couldn't answer this time but may on the next ask. */
const passing = (answer: Asked): boolean =>
  !answer.ok && answer.reason === "unavailable" && answer.final !== true;

const storeBackoff = (attempt: number): number =>
  Math.min(STORE_RETRY_FIRST_MS * 2 ** attempt, STORE_RETRY_MAX_MS);

const realDirectory = async (directory: string): Promise<void> => {
  const found = await lstat(directory).catch(() => null);
  if (found && !found.isDirectory()) await rm(directory, { force: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
};

/**
 * Puts `file` in the account folder as Claude Code's credentials file. The
 * folder stays the same folder (a kept Claude process sees it through a bind
 * mount) and the file is swapped whole, so Claude Code, which reads the file
 * again when it changes on disk, never sees half of one.
 */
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

/**
 * Copies of logins this container got before the owner's store kept them
 * (the old restore put every account's whole file here) lose their refresh
 * token, so no Claude Code in this container can renew a login on its own.
 */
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

/** What a renewal changes in the file, hashed: the tokens and whether the login ended. */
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

/**
 * One renewal, kept on this container's disk from the moment Claude Code gets
 * the full file until the owner's store has answered for what it wrote. A
 * killed turn leaves it here; the next turn to open a login in this container
 * (or in one restored from its snapshot) hands it in.
 */
type PendingRenewal = {
  key: string;
  lease: string;
  /** The login Claude Code was given (`loginState`): the same afterwards means it didn't renew. */
  given: string;
  /** The executor that took the lease; while it runs, the renewal is its own to finish. */
  executor: string | null;
  /** The renewing Claude Code; while it runs, the file may still change. */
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

/** Sets up the lease's renewal folder whole, so a half-written one is never taken for a renewal. */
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

/**
 * The unmodified Claude Code renews the login: it gets the full file in a
 * private folder no turn can see and answers one tiny request, before which it
 * renews the access token (it does that itself once five minutes or less are
 * left). It runs in its own session under its own time limit, so killing the
 * turn (which signals the turn's whole process group) never stops it between
 * Anthropic renewing the login and Claude Code writing the new file. Stella
 * only reads back the file Claude Code wrote.
 *
 * Its supervisor (the shell that becomes `timeout`, keeping its pid and start
 * time) waits for a go-ahead until its identity is in the pending file, so a
 * turn that finds this renewal left behind always knows whether Claude Code may
 * still be writing it. An executor killed before the go-ahead closes the pipe
 * and Claude Code never starts.
 */
const renewWithClaudeCode = async (directory: string, pending: PendingRenewal): Promise<void> => {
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
};

const unavailableText =
  "Stella couldn't renew your cloud Claude sign-in just now, so this turn didn't start. Try again in a minute.";

type Ask = (request: CloudClaudeLoginRequest) => Promise<Asked>;

/**
 * What came of one kept renewal: `committed` (the store took the file and
 * answered with the copy to use), `settled` (nothing left to hand in: Claude
 * Code didn't renew, or the store already has this renewal or a later one),
 * or `kept` (the store couldn't answer; the renewal stays on disk for the next
 * try, which is the only way its new refresh token survives).
 */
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
  // Only the store's own word ends a renewal: it took the file (`ended` is
  // its answer for a login Claude Code found ended) or already holds this
  // renewal or a later one (`lost`). Anything else, such as a broker that
  // no longer serves a stopped turn, leaves it for a turn that can ask.
  if (!committed.ok && (committed.reason === "lost" || committed.reason === "ended")) {
    await rm(directory, { recursive: true, force: true });
    note("commit_refused", { reason: committed.reason });
    markTurnStep("claudeLoginCommitRefused");
    return { kind: "settled" };
  }
  return { kind: "kept", credentials };
};

/** Renewals this executor is in the middle of; every other one found on disk is a leftover. */
const ownRenewals = new Set<string>();

/**
 * Hands in every renewal a killed or unlucky turn left in this container.
 * One still in its executor's hands is left to it; one whose Claude Code is
 * still running is waited for when it is `waitFor`'s login (it may be about
 * to write the only live refresh token), else left for later. Returns what
 * the store answered for `waitFor`, and whether anything is still kept.
 */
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
      // Before renewals were kept, a killed turn left its private folder
      // (named r-…) behind with no record of whose login it was.
      await rm(directory, { recursive: true, force: true });
      continue;
    }
    // Whether anyone may still write this renewal: its executor first (its
    // identity is fixed when the folder is staged), then, once that has
    // exited and can publish nothing more, the Claude Code it recorded.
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

/**
 * Keeps this container's copy of one Claude login current for a turn. The
 * copy has no refresh token; when its access token is about to end, the
 * container either picks up the file another container's Claude Code already
 * renewed, or takes the account's lease and has Claude Code renew it here,
 * handing the result back to the owner's store. A renewal stays on this
 * container's disk until the store has answered for it, however the turn
 * ends, and the next turn here hands in whatever an earlier one left.
 */
export const openCloudClaudeLoginSync = async (options: {
  key: string;
  turnId: string;
  post: CloudClaudeLoginPost;
}): Promise<CloudClaudeLoginSync> => {
  const { key, turnId } = options;
  const post: Ask = (request) => ask(options.post, turnId, request);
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
  // The store answers, so whatever an earlier turn here left can go in now,
  // before this turn picks a copy (a renewal handed in now may even bring an
  // ended login back).
  const leftovers = await settleLeftovers(post, key);
  if (leftovers.answer) first = { ok: true, ...leftovers.answer };
  if (!first.ok) {
    if (first.reason === "missing" || first.reason === "ended") {
      // Claude Code then finds no usable login and the turn says the sign-in ended.
      await rm(path.join(directory, ".credentials.json"), { force: true });
      markTurnStep("claudeLoginEnded");
      return { close: async () => undefined };
    }
    note("use_failed", { reason: first.reason, message: first.message.slice(0, 300) });
    markTurnStep("claudeLoginUnavailable");
    throw new Error(unavailableText);
  }
  if (!("file" in first)) throw new Error(unavailableText);
  let version = first.version;
  let expiresAt = first.expiresAt;
  if (await writeCredentialsFile(directory, first.file)) markTurnStep("claudeLoginCopied");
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
    if (await writeCredentialsFile(directory, answer.file)) markTurnStep("claudeLoginCopied");
  };

  /**
   * A renewal the store hasn't taken yet is still this login's newest: this
   * turn uses it meanwhile, and no lease is asked for, since renewing the
   * stored copy again would spend a refresh token Anthropic already replaced.
   */
  const keepUsing = async (credentials: string) => {
    const use = claudeUseCopy(credentials);
    const renewedTo = claudeAccessExpiry(credentials);
    if (!use || renewedTo === null || (expiresAt !== null && renewedTo <= expiresAt)) return;
    expiresAt = renewedTo;
    if (await writeCredentialsFile(directory, use)) markTurnStep("claudeLoginCopied");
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

  const renewHolding = async (grant: { lease: string; credentials: string }): Promise<void> => {
    markTurnStep("claudeLoginRenewing");
    let renewal: string | undefined;
    try {
      renewal = await stageRenewal(key, grant.lease, grant.credentials);
      ownRenewals.add(renewal);
      const pending = (await readPending(renewal))!;
      await renewWithClaudeCode(renewal, pending).catch((error: unknown) => {
        note("renew_run_failed", { message: error instanceof Error ? error.message : String(error) });
      });
      for (let attempt = 0; ; attempt += 1) {
        const settled = await settleRenewal(post, renewal, pending);
        if (settled.kind === "committed") {
          await take(settled.answer);
          markTurnStep("claudeLoginRenewed");
          return;
        }
        if (settled.kind === "settled") break;
        if (attempt + 1 >= COMMIT_ATTEMPTS || closed) {
          // The store stays unreachable: the renewal waits on disk (lease
          // still held, so no other turn spends the old refresh token) and is
          // handed in on a later check, or by the next turn here.
          note("commit_pending", {});
          await keepUsing(settled.credentials);
          settleLater();
          return;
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
  };

  const renew = async (): Promise<void> => {
    if (unsettled) {
      await handIn();
      if (!due()) return;
    }
    const until = Date.now() + WAIT_FOR_RENEWAL_MS;
    let waited = false;
    let storeAttempt = 0;
    for (;;) {
      const answer = await post({ action: "lease", key, seen: version });
      if (answer.ok && "file" in answer) {
        await take(answer);
        if (waited) markTurnStep("claudeLoginRenewedElsewhere");
        return;
      }
      if (answer.ok && "lease" in answer) {
        await renewHolding(answer);
        return;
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
      return;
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
            const work = unsettled && Date.now() >= settleAt ? handIn : due() ? renew : null;
            if (!work) return;
            inflight = work()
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
    close: async () => {
      closed = true;
      watch.interruptUnsafe();
      await inflight;
    },
  };
};
