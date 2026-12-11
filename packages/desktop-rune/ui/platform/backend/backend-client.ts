import { BackendClient, BackendRequestError, backendTokenSubject } from "@stella/contracts/backend/client";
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
/** What this computer kept while no one was signed in, on its way into the signed-in account. */
let localOwnerImport: { epoch: number; stop: () => void } | null = null;

/**
 * A signed-in account whose token can't be had right now (the backend briefly answering 503, as it
 * does while it deploys) is a retryable failure, never "no one is signed in": a missing token sends
 * calls unauthenticated, and their 401 reads as signed out, which loads such as the chat's owner
 * lookup take as final. Only a session that is gone (signed out, or rejected) gives no token.
 */
const getToken = async (options?: { force?: boolean }) => {
  const token = await getAuthToken(options?.force ? { forceRefresh: true } : {});
  if (token || localOwnerMode) return token;
  const session = getAuthSessionSnapshot();
  const signedIn = Boolean(session.data) && (session.status === "authenticated" || session.status === "unknown");
  if (!signedIn) return null;
  throw new BackendRequestError({
    code: "UNAVAILABLE",
    message: "Stella is still confirming your sign-in.",
    retryable: true,
    reason: "sign_in_unconfirmed",
  });
};

// The account's live views go through Electron main when it carries them, else over this client's
// own socket. Rune attaches `stella.host` after the UI loads, so the local store is looked up per use.
const cloudLive =
  createMainLiveTransport(baseUrl, () => accountSubject) ??
  socketLiveTransport(new BackendClient({ baseUrl, getToken }));
const liveTransport = routeLiveTransport(localOwnerHost, cloudLive, () => localOwnerMode);

/**
 * The account's backend while signed in. With no one signed in, a computer that keeps its own store
 * (the Rune desktop: `stella.host.localOwner`) answers the same calls and views itself.
 */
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

/**
 * On every signed-in start, and at each sign-in, what this computer kept while no one was signed
 * in goes into the account that took it (local-owner-import.ts); it stops when that account leaves.
 */
const syncLocalOwnerImport = (): void => {
  const subject = accountKey && !localOwnerMode ? accountSubject : null;
  if (localOwnerImport && subject && localOwnerImport.epoch === accountEpoch) return;
  localOwnerImport?.stop();
  localOwnerImport = null;
  if (!subject) return;
  const epoch = accountEpoch;
  const current = () => accountEpoch === epoch && accountSubject === subject && accountKey !== null && !localOwnerMode;
  const changed = () => new Error("The account changed.");
  // Every request is sent only with a token that is this account's own, checked after it resolves
  // (a lookup begun before another account signed in can return that account's token) and again on
  // every retry; requests still out when the account changes are cancelled.
  const ownToken = async (options?: { force?: boolean }) => {
    if (!current()) throw changed();
    const token = await getToken(options);
    if (!current() || backendTokenSubject(token) !== subject) throw changed();
    return token;
  };
  localOwnerImport = {
    epoch,
    stop: startLocalOwnerImport({
      owner: localOwnerHost,
      subject,
      current,
      // Its own client, which never reaches this computer's store.
      client: () =>
        new BackendClient({
          baseUrl,
          getToken: ownToken,
          fetch: (input: string, init: RequestInit) => (current() ? fetch(input, init) : Promise.reject(changed())),
        }),
    }),
  };
};

export const subscribeBackendAccount = (listener: () => void): (() => void) => {
  epochListeners.add(listener);
  return () => epochListeners.delete(listener);
};

export const readBackendAccountEpoch = (): number => accountEpoch;

/** Whether the backend client reaches this computer's own store (no one is signed in). */
export const readLocalOwnerMode = (): boolean => localOwnerMode;
