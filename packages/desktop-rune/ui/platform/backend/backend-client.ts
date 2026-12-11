import { BackendClient, BackendRequestError, backendTokenSubject } from "@stella/contracts/backend/client";
import { translateNow } from "@/shared/i18n";
import { getAuthToken } from "@/global/auth/services/auth-token";
import { getAuthSessionSnapshot } from "@/global/auth/services/auth-session";
import { backendUrl } from "./backend-url";
import { createMainLiveTransport } from "./main-live-transport";
import { startLocalOwnerImport } from "./local-owner-import";
import {
  localOwnerHost,
  routeLiveTransport,
  socketLiveTransport,
} from "./local-owner-transport";

export { backendUrl };

if (!backendUrl) {
  console.warn(
    "VITE_STELLA_BACKEND_URL is not set; cloud-backed features remain unavailable until this build is configured.",
  );
}

export const backendSocketUrl = backendUrl.replace(/^http/, "ws");

const baseUrl = backendUrl || "http://127.0.0.1:8787";

let accountEpoch = 0;
let accountKey: string | null = null;
let accountSubject: string | null = null;

let localOwnerMode = false;
let localOwnerImport: { epoch: number; stop: () => void } | null = null;

const getToken = async (options?: { force?: boolean }) => {
  const token = await getAuthToken(options?.force ? { forceRefresh: true } : {});
  if (token || localOwnerMode) return token;
  const session = getAuthSessionSnapshot();
  const signedIn = Boolean(session.data) && (session.status === "authenticated" || session.status === "unknown");
  if (!signedIn) return null;
  throw new BackendRequestError({
    code: "UNAVAILABLE",
    message: translateNow("ui.backend.signInUnconfirmed"),
    retryable: true,
    reason: "sign_in_unconfirmed",
  });
};

const cloudLive =
  createMainLiveTransport(baseUrl, () => accountSubject) ??
  socketLiveTransport(new BackendClient({ baseUrl, getToken }));
const liveTransport = routeLiveTransport(localOwnerHost, cloudLive, () => localOwnerMode);

export const backendClient = new BackendClient({
  baseUrl,
  getToken,
  fetch: (input: string, init: RequestInit) => {
    const owner = localOwnerMode ? localOwnerHost() : null;
    return owner ? owner.fetch(input, init) : fetch(input, init);
  },
  liveTransport,
});

if (typeof window !== "undefined") {
  window.addEventListener("online", () => backendClient.nudge());
}

const epochListeners = new Set<() => void>();

export const setBackendAccount = (
  key: string | null,
  subject: string | null,
  signedOut = false,
): void => {
  const local = signedOut && key === null && localOwnerHost() !== null;
  if (key === accountKey && local === localOwnerMode) return;
  accountKey = key;
  accountSubject = subject;
  localOwnerMode = local;
  accountEpoch += 1;
  backendClient.reconnect();
  for (const listener of epochListeners) listener();
  syncLocalOwnerImport();
};

const syncLocalOwnerImport = (): void => {
  const subject = accountKey && !localOwnerMode ? accountSubject : null;
  if (localOwnerImport && subject && localOwnerImport.epoch === accountEpoch) return;
  localOwnerImport?.stop();
  localOwnerImport = null;
  if (!subject) return;
  const bound = accountBoundClient(subject);
  if (!bound) return;
  localOwnerImport = {
    epoch: accountEpoch,
    stop: startLocalOwnerImport({
      owner: localOwnerHost,
      subject,
      current: bound.current,
      client: bound.newClient,
    }),
  };
};

export class AccountChangedError extends BackendRequestError {
  constructor() {
    super({ code: "UNAVAILABLE", message: translateNow("ui.backend.accountChanged"), retryable: false, reason: "account_changed" });
    this.name = "AccountChangedError";
  }
}

export const accountBoundClient = (
  subject: string,
): { current: () => boolean; newClient: () => BackendClient } | null => {
  const epoch = accountEpoch;
  const current = () => accountEpoch === epoch && accountSubject === subject && accountKey !== null && !localOwnerMode;
  if (!current()) return null;
  const ownToken = async (options?: { force?: boolean }) => {
    if (!current()) throw new AccountChangedError();
    let token = await getToken(options);
    if (current() && backendTokenSubject(token) !== subject && !options?.force) token = await getToken({ force: true });
    if (!current() || backendTokenSubject(token) !== subject) throw new AccountChangedError();
    return token;
  };
  return {
    current,
    newClient: () =>
      new BackendClient({
        baseUrl,
        getToken: ownToken,
        fetch: (input: string, init: RequestInit) =>
          current() ? fetch(input, init) : Promise.reject(new AccountChangedError()),
      }),
  };
};

export const readBackendAccountOwner = (): string | null =>
  localOwnerMode ? LOCAL_OWNER : accountKey !== null ? accountSubject : null;

export const LOCAL_OWNER = "local";

export const subscribeBackendAccount = (listener: () => void): (() => void) => {
  epochListeners.add(listener);
  return () => epochListeners.delete(listener);
};

export const readBackendAccountEpoch = (): number => accountEpoch;

/** The signed-in account whose store the backend client reaches; null with no one signed in (or this computer's own store). */
export const readBackendAccountSubject = (): string | null =>
  accountKey !== null && !localOwnerMode ? accountSubject : null;

export const readLocalOwnerMode = (): boolean => localOwnerMode;

/**
 * A short-lived BackendClient bound to one concrete account epoch + subject (or local-owner mode).
 * Every token lookup, request send, and 401 retry verifies the same authority is still active, and
 * switching accounts immediately aborts any in-flight request.
 */
export const createAccountBoundClient = (
  expectedEpoch: number,
  expectedSubject: string | null,
): { client: BackendClient; dispose: () => void } | null => {
  const isCurrent = (): boolean =>
    expectedSubject !== null
      ? accountEpoch === expectedEpoch && accountSubject === expectedSubject && accountKey !== null && !localOwnerMode
      : accountEpoch === expectedEpoch && localOwnerMode;

  if (!isCurrent()) return null;

  const changed = () => new Error("The account changed.");
  const controller = new AbortController();
  const unsub = subscribeBackendAccount(() => {
    if (!isCurrent() && !controller.signal.aborted) controller.abort(changed());
  });

  const ownToken = async (options?: { force?: boolean }) => {
    if (!isCurrent()) throw changed();
    const token = await getToken(options);
    if (!isCurrent()) throw changed();
    if (expectedSubject !== null && backendTokenSubject(token) !== expectedSubject) throw changed();
    return token;
  };

  const client = new BackendClient({
    baseUrl,
    getToken: ownToken,
    fetch: (input: string, init: RequestInit) => {
      if (!isCurrent() || controller.signal.aborted) return Promise.reject(changed());
      const signal =
        init.signal && typeof AbortSignal !== "undefined" && "any" in AbortSignal
          ? AbortSignal.any([init.signal, controller.signal])
          : controller.signal;
      const merged: RequestInit = { ...init, signal };
      const owner = localOwnerMode ? localOwnerHost() : null;
      return owner ? owner.fetch(input, merged) : fetch(input, merged);
    },
  });

  return {
    client,
    dispose: () => {
      unsub();
      if (!controller.signal.aborted) controller.abort();
      client.dispose();
    },
  };
};
