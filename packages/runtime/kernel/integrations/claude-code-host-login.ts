// Hands Claude Code its claude.ai login on macOS instead of letting it look the login up itself.
//
// Claude Code finds its macOS login through the user's Keychain search list, so a wrong search
// list (or default keychain) makes every login read "Not logged in" although nothing was signed
// out. Stella reads the stored login by explicit path (claude-login-store.ts) and gives Claude
// Code the access token on a private pipe (file descriptor 3, which Claude Code reads once and
// closes over; never the command line or the environment). While the process lives, Stella
// renews the login before the token ends, under Claude Code's own refresh lock, writes the
// renewal back by explicit path, and pushes the new token into the process over its stdin
// (`update_environment_variables`, which Claude Code withholds from the commands it runs). A
// refused request makes Claude Code wait for a pushed token, and its `api_retry` notice tells
// Stella to send one.
//
// Only access tokens reach Claude Code; the refresh token stays where it is stored. A config
// folder with no usable stored login runs Claude Code as before, so its own messages (and
// Stella's sign-in handling) still apply.

import { serverNow, steadyNow } from "@stella/contracts/server-clock";
import crypto from "node:crypto";
import { statSync } from "node:fs";
import type { Writable } from "node:stream";
import {
  readClaudeLogin,
  renewClaudeLogin,
  writeClaudeLogin,
  type ClaudeStoredLogin,
} from "@stella/node-shared/integrations/claude-login-store.js";
import { forkDelayed, sleep } from "@stella/node-shared/shared/effect-timers.js";
import { isStandInActive } from "@stella/contracts/stand-in";

export const CLAUDE_HOST_LOGIN_FD = 3;
const RENEW_BEFORE_END_MS = 10 * 60_000;
const RECHECK_MS = 60_000;
const REFUSED_RECHECK_MS = 15_000;
const REFUSED_WAIT_MS = 60_000;
const READ_CACHE_MS = 10_000;
const NEGATIVE_CACHE_MS = 60_000;
const KEYCHAIN_SWR_MS = 5 * 60_000;
const KEYCHAIN_MAX_CACHE_MS = 15 * 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

type CachedRead = {
  at: number;
  promise: Promise<ClaudeStoredLogin | null>;
  resolved?: ClaudeStoredLogin | null;
  hasResolved?: boolean;
  fileMtimeMs?: number;
  refreshing?: Promise<void>;
};

type Account = {
  read?: CachedRead;
  renewing?: Promise<ClaudeStoredLogin | null>;
  unsaved?: { login: ClaudeStoredLogin; spentRefreshToken: string };
};

const accounts = new Map<string, Account>();
const keyOf = (configDir: string | null) => configDir ?? "";
const accountFor = (configDir: string | null): Account => {
  const key = keyOf(configDir);
  let account = accounts.get(key);
  if (!account) {
    account = {};
    accounts.set(key, account);
  }
  return account;
};

const label = (configDir: string | null) => (configDir ? configDir.split("/").filter(Boolean).at(-1) : "default");

const expiresAtOf = (login: ClaudeStoredLogin): number | undefined =>
  typeof login.oauth.expiresAt === "number" && Number.isFinite(login.oauth.expiresAt) ? login.oauth.expiresAt : undefined;

const hasRefreshToken = (login: ClaudeStoredLogin) =>
  typeof login.oauth.refreshToken === "string" && login.oauth.refreshToken.length > 0;

const usable = (login: ClaudeStoredLogin, now = serverNow()): boolean => {
  if (login.oauth.loginEnded !== undefined) return false;
  const loginEnd = login.oauth.refreshTokenExpiresAt;
  if (typeof loginEnd === "number" && loginEnd <= now) return false;
  const expiresAt = expiresAtOf(login);
  return hasRefreshToken(login) || expiresAt === undefined || expiresAt > now;
};

const fileMtimeOf = (login: ClaudeStoredLogin | null): number | undefined => {
  if (!login || login.source.kind !== "file") return undefined;
  try {
    return statSync(login.source.file).mtimeMs;
  } catch {
    return undefined;
  }
};

const fetchStoredLogin = async (
  account: Account,
  configDir: string | null,
): Promise<ClaudeStoredLogin | null> => {
  const stored = await readClaudeLogin(configDir).catch(() => null);
  const unsaved = account.unsaved;
  if (!unsaved) return stored;
  if (stored && stored.oauth.refreshToken === unsaved.spentRefreshToken) {
    try {
      await writeClaudeLogin({ ...unsaved.login, source: stored.source });
      account.unsaved = undefined;
    } catch {}
    return unsaved.login;
  }
  account.unsaved = undefined;
  return stored;
};

const cacheReadEntry = (
  account: Account,
  at: number,
  promise: Promise<ClaudeStoredLogin | null>,
): CachedRead => {
  const entry: CachedRead = { at, promise };
  void promise.then((resolved) => {
    entry.resolved = resolved;
    entry.hasResolved = true;
    entry.fileMtimeMs = fileMtimeOf(resolved);
  });
  account.read = entry;
  return entry;
};

const scheduleSwrRefresh = (
  account: Account,
  cached: CachedRead,
  configDir: string | null,
): void => {
  if (cached.refreshing) return;
  let resolveRefresh!: () => void;
  cached.refreshing = new Promise<void>((resolve) => {
    resolveRefresh = resolve;
  });
  forkDelayed(0, () => {
    void fetchStoredLogin(account, configDir)
      .then((refreshed) => {
        if (account.read === cached) {
          account.read = {
            at: steadyNow(),
            promise: Promise.resolve(refreshed),
            resolved: refreshed,
            hasResolved: true,
            fileMtimeMs: fileMtimeOf(refreshed),
          };
        }
      })
      .catch(() => undefined)
      .finally(() => {
        cached.refreshing = undefined;
        resolveRefresh();
      });
  });
};

const readStored = async (configDir: string | null, fresh: boolean): Promise<ClaudeStoredLogin | null> => {
  const account = accountFor(configDir);
  const now = steadyNow();
  const cached = account.read;
  if (!fresh && cached) {
    const age = now - cached.at;
    if (age < READ_CACHE_MS) return await cached.promise;
    if (cached.hasResolved) {
      if (!cached.resolved) {
        if (age < NEGATIVE_CACHE_MS) {
          scheduleSwrRefresh(account, cached, configDir);
          return null;
        }
      } else if (usable(cached.resolved)) {
        const login = cached.resolved;
        const expiresAt = expiresAtOf(login);
        const hasHeadroom = expiresAt === undefined || expiresAt - serverNow() > RENEW_BEFORE_END_MS + 60_000;
        if (hasHeadroom) {
          if (login.source.kind === "file") {
            const currentMtime = fileMtimeOf(login);
            if (currentMtime !== undefined && currentMtime === cached.fileMtimeMs) {
              return login;
            }
          } else if (login.source.kind === "keychain" && age < KEYCHAIN_MAX_CACHE_MS) {
            if (age >= KEYCHAIN_SWR_MS) {
              scheduleSwrRefresh(account, cached, configDir);
            }
            return login;
          }
        }
      }
    }
  }
  const promise = fetchStoredLogin(account, configDir);
  cacheReadEntry(account, now, promise);
  return await promise;
};

const renew = (configDir: string | null, heldAccessToken: string | null): Promise<ClaudeStoredLogin | null> => {
  const account = accountFor(configDir);
  if (account.renewing) return account.renewing;
  const run = (async () => {
    const stored = await readStored(configDir, true);
    if (!stored) return null;
    if (heldAccessToken !== null && stored.oauth.accessToken !== heldAccessToken) return stored;
    if (!hasRefreshToken(stored)) return stored;
    if (account.unsaved) return stored;
    const outcome = await renewClaudeLogin(configDir, stored.oauth.accessToken);
    if (!outcome.ok) {
      console.warn(`[claude-login] renewing the Claude login for ${label(configDir)} didn't work: ${outcome.detail}`);
      return stored;
    }
    if (outcome.unsaved) {
      console.warn(`[claude-login] the renewed Claude login for ${label(configDir)} couldn't be saved; keeping it in memory`);
      account.unsaved = { login: outcome.login, spentRefreshToken: stored.oauth.refreshToken! };
    }
    account.read = {
      at: steadyNow(),
      promise: Promise.resolve(outcome.login),
      resolved: outcome.login,
      hasResolved: true,
      fileMtimeMs: fileMtimeOf(outcome.login),
    };
    return outcome.login;
  })().finally(() => {
    if (account.renewing === run) account.renewing = undefined;
  });
  account.renewing = run;
  return run;
};

const currentLogin = async (configDir: string | null, fresh = false): Promise<ClaudeStoredLogin | null> => {
  const stored = await readStored(configDir, fresh);
  if (!stored || !usable(stored)) return stored;
  const expiresAt = expiresAtOf(stored);
  if (expiresAt !== undefined && expiresAt - serverNow() < RENEW_BEFORE_END_MS && hasRefreshToken(stored)) {
    return (await renew(configDir, stored.oauth.accessToken)) ?? stored;
  }
  return stored;
};

export type ClaudeHostLogin = {
  env: Record<string, string>;
  stdio: ["pipe", "pipe", "pipe", "pipe"];
  handOver(pipe: Writable | null | undefined): void;
  attach(write: (line: string) => void): void;
  handle(event: Record<string, unknown>): boolean;
  sync(): Promise<void>;
  close(): void;
};

export const prepareClaudeHostLogin = async (configDir: string | null): Promise<ClaudeHostLogin | null> => {
  if (process.platform !== "darwin" || isStandInActive(process.env)) return null;
  const first = await currentLogin(configDir).catch(() => null);
  if (!first || !usable(first)) return null;
  let held = first.oauth.accessToken;
  let heldExpiresAt = expiresAtOf(first);
  let write: ((line: string) => void) | null = null;
  let cancelTimer: (() => void) | null = null;
  let closed = false;
  const pushIds = new Set<string>();

  const push = (login: ClaudeStoredLogin | null): boolean => {
    if (closed || !write || !login || !usable(login) || login.oauth.accessToken === held) return false;
    held = login.oauth.accessToken;
    heldExpiresAt = expiresAtOf(login);
    const requestId = `stella-login-${crypto.randomUUID()}`;
    pushIds.add(requestId);
    write(
      JSON.stringify({
        type: "update_environment_variables",
        variables: { CLAUDE_CODE_OAUTH_TOKEN: login.oauth.accessToken },
        request_id: requestId,
      }),
    );
    schedule();
    return true;
  };

  const schedule = () => {
    cancelTimer?.();
    cancelTimer = null;
    if (closed || heldExpiresAt === undefined) return;
    const wait = Math.max(heldExpiresAt - RENEW_BEFORE_END_MS - serverNow(), RECHECK_MS);
    cancelTimer = forkDelayed(Math.min(wait, MAX_TIMER_MS), () => void due());
  };

  const due = async () => {
    if (closed) return;
    const next = await currentLogin(configDir, true).catch(() => null);
    if (!push(next)) schedule();
  };

  const refused = async () => {
    if (closed) return;
    if (push(await renew(configDir, held).catch(() => null))) return;
    await sleep(REFUSED_RECHECK_MS);
    if (!closed) push(await readStored(configDir, true).catch(() => null));
  };

  return {
    env: {
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: String(CLAUDE_HOST_LOGIN_FD),
      CLAUDE_CODE_OAUTH_401_WAIT_MS: String(REFUSED_WAIT_MS),
      // Claude Code takes a handed-over token as inference-only, and then won't read the plan's usage.
      ...(first.oauth.scopes?.includes("user:profile") ? { CLAUDE_CODE_OAUTH_SCOPES: "user:inference user:profile" } : {}),
      ...(typeof first.oauth.subscriptionType === "string" && first.oauth.subscriptionType
        ? { CLAUDE_CODE_SUBSCRIPTION_TYPE: first.oauth.subscriptionType }
        : {}),
      ...(typeof first.oauth.rateLimitTier === "string" && first.oauth.rateLimitTier
        ? { CLAUDE_CODE_RATE_LIMIT_TIER: first.oauth.rateLimitTier }
        : {}),
    },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    handOver(pipe) {
      if (!pipe) return;
      pipe.on("error", () => undefined);
      pipe.end(`${first.oauth.accessToken}\n`);
    },
    attach(writeLine) {
      write = writeLine;
      schedule();
    },
    handle(event) {
      if (event.type === "control_response") {
        const response = event.response as { request_id?: unknown } | undefined;
        const id = typeof response?.request_id === "string" ? response.request_id : "";
        if (!pushIds.has(id)) return false;
        pushIds.delete(id);
        return true;
      }
      if (event.type === "system" && event.subtype === "api_retry" && event.error_status === 401) {
        void refused();
      }
      return false;
    },
    async sync() {
      if (closed) return;
      push(await currentLogin(configDir).catch(() => null));
    },
    close() {
      closed = true;
      write = null;
      cancelTimer?.();
      cancelTimer = null;
    },
  };
};
