import * as SecureStore from "./secure-store";
import { isSelfHostedLaunch } from "./server-registry";

const CONSENT_KEY = isSelfHostedLaunch
  ? "stella-mobile_ai-data-consent-selfhosted-v2"
  : "stella-mobile_ai-data-consent-v5";

// Consent belongs to whoever gave it: the signed-in account on this server (the store is already
// per server), or the device while signed out. Signing out or switching accounts asks again, so one
// account never sends under another's agreement. A grant from before it was kept per account
// (stored under CONSENT_KEY itself) moves to the account signed in when the app first learns who
// that is, which is the account that gave it; a later sign-in doesn't inherit it.

/** Whose consent applies: an account id, "" while signed out, undefined until the session is known. */
let principal: string | undefined;
let legacyChecked = false;
let cached: { principal: string; agreed: boolean } | null = null;
let loading: { principal: string; promise: Promise<boolean> } | null = null;
/** What was waiting on consent (a send): `grant` once it is given, `drop` if it isn't. */
let afterGrant: { grant: () => void; drop: () => void } | null = null;

const keyFor = (who: string) =>
  who ? `${CONSENT_KEY}.account.${who.replace(/[^A-Za-z0-9._-]/g, "_")}` : `${CONSENT_KEY}.device`;

/** Ends what was waiting without doing it (declined, or a newer request took its place). */
const dropWaiting = () => {
  const waiting = afterGrant;
  afterGrant = null;
  waiting?.drop();
};

/** Where the waiting content goes, for the sheet's wording: through Stella's cloud, or straight to a paired computer. */
export type AiConsentRoute = "cloud" | "computer";
let askedRoute: AiConsentRoute = "cloud";
export const aiConsentAskedRoute = (): AiConsentRoute => askedRoute;

type Listener = () => void;
const requestListeners = new Set<Listener>();
/** Waiting for the current account's (or device's) consent, as held attachment uploads are. */
const agreedListeners = new Set<Listener>();
const noteAgreed = () => {
  for (const listener of [...agreedListeners]) listener();
};

/** Resolves once consent applies (at once if it already does); never while `signal` is aborted. */
export function whenAiConsentGiven(signal: AbortSignal): Promise<void> {
  if (hasAiConsent()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      if (!hasAiConsent()) return;
      agreedListeners.delete(done);
      resolve();
    };
    agreedListeners.add(done);
    void loadAiConsent();
    signal.addEventListener(
      "abort",
      () => {
        agreedListeners.delete(done);
        reject(new Error("Upload removed."));
      },
      { once: true },
    );
  });
}

/** The signed-in account (null while signed out), from the root layout as the session settles. */
export function setAiConsentAccount(userId: string | null): void {
  const next = userId?.trim() ?? "";
  if (next === principal) return;
  principal = next;
  cached = null;
  loading = null;
  dropWaiting();
  void loadAiConsent();
}

export async function loadAiConsent(): Promise<boolean> {
  const who = principal;
  if (who === undefined) return false;
  if (cached?.principal === who) return cached.agreed;
  if (loading?.principal !== who) loading = { principal: who, promise: readConsent(who) };
  return await loading.promise;
}

async function readConsent(who: string): Promise<boolean> {
  let agreed = (await SecureStore.getItemAsync(keyFor(who))) === "1";
  if (!legacyChecked) {
    legacyChecked = true;
    if ((await SecureStore.getItemAsync(CONSENT_KEY)) === "1") {
      if (!agreed) await SecureStore.setItemAsync(keyFor(who), "1");
      await SecureStore.deleteItemAsync(CONSENT_KEY);
      agreed = true;
    }
  }
  if (principal === who && cached?.principal !== who) {
    cached = { principal: who, agreed };
    if (agreed) noteAgreed();
  }
  return agreed;
}

export async function grantAiConsent(): Promise<void> {
  const who = principal ?? "";
  cached = { principal: who, agreed: true };
  loading = null;
  noteAgreed();
  await SecureStore.setItemAsync(keyFor(who), "1");
  const next = afterGrant;
  afterGrant = null;
  next?.grant();
}

/** Consent was declined: what was waiting on it doesn't happen. */
export function declineAiConsent(): void {
  dropWaiting();
}

export function hasAiConsent(): boolean {
  return principal !== undefined && cached?.principal === principal && cached.agreed;
}

/**
 * Asks for consent; `then` runs once it is given. A decline or a newer request drops it instead,
 * and `dropped` says so, so a send waiting on it ends once, either sent or not. Already agreed
 * (read from the store if it wasn't yet), `then` runs without asking.
 */
export function requestAiConsent(then?: () => void, dropped?: () => void, route: AiConsentRoute = "cloud"): void {
  dropWaiting();
  askedRoute = route;
  const waiting = then ? { grant: then, drop: dropped ?? (() => undefined) } : null;
  afterGrant = waiting;
  void loadAiConsent().then((agreed) => {
    if (afterGrant !== waiting) return;
    if (agreed) {
      afterGrant = null;
      waiting?.grant();
      return;
    }
    // Only the newest screen asking shows the sheet: a computer's chat opened over the account's
    // answers it alone, so no second sheet is left open underneath.
    [...requestListeners].at(-1)?.();
  });
}

/**
 * Resolves true once consent is given (at once if it already was), false when it's declined or a
 * newer request takes its place. With no screen open to ask, it resolves false.
 */
export async function ensureAiConsent(): Promise<boolean> {
  if (await loadAiConsent()) return true;
  if (requestListeners.size === 0) return false;
  return await new Promise<boolean>((resolve) => {
    requestAiConsent(
      () => resolve(true),
      () => resolve(false),
    );
  });
}

export function subscribeAiConsentRequested(listener: Listener): () => void {
  requestListeners.add(listener);
  return () => {
    requestListeners.delete(listener);
  };
}

/** Forgets the current account's (or device's) consent: its account was deleted. */
export function clearAiConsent(): void {
  const who = principal ?? "";
  cached = { principal: who, agreed: false };
  loading = null;
  dropWaiting();
  void SecureStore.deleteItemAsync(keyFor(who));
  void SecureStore.deleteItemAsync(CONSENT_KEY);
}
