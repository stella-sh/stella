import {
  BackendClient,
  BackendRequestError,
  backendTokenExpiryMs,
} from "@stella/contracts/backend/client";
import {
  leaseBackendClient,
  type BackendClientLease,
} from "@stella/contracts/backend/shared-client";
import type { OwnerIdentity } from "@stella/contracts/backend/conversations";
import { raceWithTimeoutError } from "./cloud-effect-runtime.js";
import { currentWorkAccount, currentWorkChat, isOtherAccounts, OTHER_ACCOUNT_MESSAGE, OtherAccountError, workAccountOf } from "../shared/work-accounts.js";

const OWNER_IDENTITY_TIMEOUT_MS = 15_000;
const OWNER_IDENTITY_AUTH_BACKOFF_BASE_MS = 10_000;
const OWNER_IDENTITY_AUTH_BACKOFF_MAX_MS = 5 * 60_000;

export const ACCOUNT_FENCE_REASON = "account_changed";

type BackendSessionState = {
  backendUrl: string | null;
  authToken: string | null;
};

const sanitizeBackendUrl = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
};

export const tokenSubject = (token: string | null): string | null => {
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const json = JSON.parse(
      Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    ) as { sub?: unknown };
    return typeof json.sub === "string" ? json.sub : null;
  } catch {
    return null;
  }
};

export type BackendSession = ReturnType<typeof createBackendSession>;

export const createBackendSession = (
  getState: () => BackendSessionState,
  mintToken?: () => Promise<string | null>,
) => {
  let lease: BackendClientLease | null = null;
  let clientUrl: string | null = null;
  let subject: string | null = null;
  let identity: { subject: string | null; value: Promise<OwnerIdentity> } | null = null;
  let identityAuthFailure: {
    token: string | null;
    url: string | null;
    epoch: number;
    error: BackendRequestError;
    failures: number;
    until: number;
  } | null = null;
  let lastToken: string | null = null;
  let lastUrl: string | null = null;
  let authEpoch = 0;
  let forcing: Promise<string> | null = null;

  const cachedToken = (): string | null => getState().authToken?.trim() || null;

  const syncTokenState = (): { token: string | null; url: string | null; epoch: number } => {
    const token = cachedToken();
    const url = getState().backendUrl;
    if (token !== lastToken || url !== lastUrl) {
      lastToken = token;
      lastUrl = url;
      authEpoch += 1;
      identityAuthFailure = null;
    }
    return { token, url, epoch: authEpoch };
  };

  const mintNewerToken = async (): Promise<string> => {
    const previous = cachedToken();
    const previousExpiry = backendTokenExpiryMs(previous);
    const minted = (await mintToken?.())?.trim() || null;
    const next = minted ?? cachedToken();
    const nextExpiry = backendTokenExpiryMs(next);
    const isNewer =
      next !== null &&
      next !== previous &&
      (previousExpiry === null || nextExpiry === null || nextExpiry > previousExpiry);
    if (!isNewer) {
      throw new Error("Stella could not mint a newer cloud token.");
    }
    return next;
  };

  const forceToken = async (): Promise<string> => {
    if (forcing) return await forcing;
    const attempt = mintNewerToken();
    forcing = attempt;
    try {
      return await attempt;
    } finally {
      if (forcing === attempt) forcing = null;
    }
  };

  const get = (): BackendClient | null => {
    const url = getState().backendUrl;
    if (!url) return null;
    if (lease && clientUrl === url) return lease.client;
    lease?.release();
    lease = leaseBackendClient({
      baseUrl: url,
      getToken: async (options) =>
        options?.force ? await forceToken() : cachedToken(),
    });
    clientUrl = url;
    return lease.client;
  };

  let fenced: { url: string; scope: string; client: BackendClient } | null = null;

  const fencedClient = (
    scope: string,
    scopeOf: (token: string | null) => string | null,
  ): BackendClient | null => {
    const url = getState().backendUrl;
    if (!url) return null;
    if (fenced && fenced.url === url && fenced.scope === scope) return fenced.client;
    fenced?.client.dispose();
    const client = new BackendClient({
      baseUrl: url,
      getToken: async (options) => {
        const token = options?.force
          ? await forceToken().catch(() => cachedToken())
          : cachedToken();
        if (!token || scopeOf(token) !== scope) {
          throw new BackendRequestError({
            code: "UNAUTHENTICATED",
            message: "Another Stella account is signed in now; this belongs to the one that made it.",
            retryable: false,
            reason: ACCOUNT_FENCE_REASON,
          });
        }
        return token;
      },
    });
    fenced = { url, scope, client };
    return client;
  };

  const workClients = new Map<string, BackendClient>();

  /** The client for what a chat's work asks: it takes the sign-in only from the account the work belongs to. */
  const forWork = (): BackendClient => {
    const account = currentWorkAccount();
    const chat = currentWorkChat();
    const url = getState().backendUrl;
    if (account === undefined && isOtherAccounts(cachedToken())) throw new OtherAccountError();
    if ((account === undefined && chat === undefined) || !url) return requireClient();
    const key = `${url}\0${account ?? `chat:${chat}`}`;
    const known = workClients.get(key);
    if (known) return known;
    const client = new BackendClient({
      baseUrl: url,
      getToken: async (options) => {
        const token = options?.force ? await forceToken().catch(() => cachedToken()) : cachedToken();
        // Work started signed out gets its account while it runs, so that is looked up with each token.
        if (isOtherAccounts(token, account ?? workAccountOf(chat!))) {
          throw new BackendRequestError({
            code: "UNAUTHENTICATED",
            message: OTHER_ACCOUNT_MESSAGE,
            retryable: false,
            reason: ACCOUNT_FENCE_REASON,
          });
        }
        return token;
      },
    });
    workClients.set(key, client);
    return client;
  };

  const requireClient = (): BackendClient => {
    const current = get();
    if (!current) throw new Error("Stella's cloud is not configured on this device yet.");
    return current;
  };

  return {
    client: get,
    fencedClient,
    forWork,
    require: requireClient,
    setBackendUrl(value: string | null): void {
      getState().backendUrl =
        sanitizeBackendUrl(value) ?? sanitizeBackendUrl(process.env.STELLA_BACKEND_URL);
      identityAuthFailure = null;
    },
    noteAuthToken(): void {
      syncTokenState();
      const next = tokenSubject(getState().authToken);
      if (next === subject) return;
      subject = next;
      identity = null;
      lease?.noteAuthToken(getState().authToken);
    },
    async ownerIdentity(): Promise<OwnerIdentity> {
      const state = syncTokenState();
      if (identity && identity.subject === subject) return await identity.value;
      const sameAuth =
        identityAuthFailure !== null &&
        identityAuthFailure.token === state.token &&
        identityAuthFailure.url === state.url &&
        identityAuthFailure.epoch === state.epoch;
      if (sameAuth && Date.now() < identityAuthFailure!.until) {
        throw identityAuthFailure!.error;
      }
      const prevFailures = sameAuth ? identityAuthFailure!.failures : 0;
      const value = raceWithTimeoutError(
        requireClient().call("owner.identity", {}),
        OWNER_IDENTITY_TIMEOUT_MS,
        () => new Error("Stella's cloud did not confirm your account in time. Try again in a moment."),
      );
      identity = { subject, value };
      try {
        const result = await value;
        if (identityAuthFailure?.epoch === state.epoch) identityAuthFailure = null;
        return result;
      } catch (error) {
        if (identity?.value === value) identity = null;
        if (error instanceof BackendRequestError && error.code === "UNAUTHENTICATED") {
          const after = syncTokenState();
          if (after.token === state.token && after.url === state.url && after.epoch === state.epoch) {
            const failures = prevFailures + 1;
            const wait = Math.min(
              OWNER_IDENTITY_AUTH_BACKOFF_MAX_MS,
              OWNER_IDENTITY_AUTH_BACKOFF_BASE_MS * 2 ** (failures - 1),
            );
            identityAuthFailure = {
              token: after.token,
              url: after.url,
              epoch: after.epoch,
              error,
              failures,
              until: Date.now() + wait,
            };
          }
        }
        throw error;
      }
    },
    forgetOwnerIdentity(): void {
      identity = null;
      identityAuthFailure = null;
    },
    dispose(): void {
      identity = null;
      identityAuthFailure = null;
      fenced?.client.dispose();
      fenced = null;
      for (const client of workClients.values()) client.dispose();
      workClients.clear();
      lease?.release();
      lease = null;
      clientUrl = null;
    },
  };
};

export const initialBackendUrl = (): string | null =>
  sanitizeBackendUrl(process.env.STELLA_BACKEND_URL);
