// The phone's AI data-sharing consent (App Review 5.1.2(i), Google Play User Data): nothing goes to
// an AI service until the person has read who receives what and agreed. Asked at the first chat
// send, dictation, live Voice or View AI request; declining sends nothing. Kept per account (or
// per device while signed out) in the server's own storage, so another account or server asks
// again, and asked again whenever the disclosure's text changes. Kept per destination too: the
// computer sheet promises "not Stella's cloud", so agreeing to it never covers anything that goes
// through the cloud (Voice, dictation, read-aloud, View AI). Stella's cloud sheet names both routes,
// so it covers a paired computer's chat as well; a self-hosted server's sheet names only that server.

import { useSyncExternalStore } from "react";
import { AI_DATA_SHARING } from "@stella/contracts/legal-text";
import { getAuthSessionSnapshot, subscribeAuthSession } from "@/global/auth/services/auth-session";
import { isSelfHostedLaunch } from "../../../js/servers";

export const AI_CONSENT_RECIPIENTS = isSelfHostedLaunch ? AI_DATA_SHARING.selfHostedRecipients : AI_DATA_SHARING.hostedRecipients;

const disclosureVersion = (() => {
  const text = [AI_DATA_SHARING.intro, AI_DATA_SHARING.data, AI_CONSENT_RECIPIENTS, AI_DATA_SHARING.handling].join("\n");
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
})();

const accountKey = (): string => {
  const data = getAuthSessionSnapshot().data as { user?: { id?: string | null; isAnonymous?: boolean | null } | null } | null;
  const user = data?.user;
  return user?.id && user.isAnonymous !== true ? `account.${user.id}` : "device";
};

/** Where the waiting content goes, for the sheet's wording: through Stella's cloud, or to a paired computer. */
export type AiConsentRoute = "cloud" | "computer";

const storageKey = (route: AiConsentRoute, account = accountKey()) => `stella-ai-consent.${disclosureVersion}.${route}.${account}`;
// Grants from before they were kept per destination may have been given on the computer sheet: they
// still cover a paired computer's chat, never the cloud.
const legacyKey = (account = accountKey()) => `stella-ai-consent.${disclosureVersion}.${account}`;

const agreedThisRun = new Set<string>();

const has = (key: string): boolean => {
  if (agreedThisRun.has(key)) return true;
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};

// What agreeing to `granted`'s sheet covers.
const covers = (granted: AiConsentRoute, route: AiConsentRoute): boolean =>
  granted === route || (granted === "cloud" && !isSelfHostedLaunch);

const stored = (route: AiConsentRoute): boolean => {
  const account = accountKey();
  if (has(storageKey("cloud", account)) && covers("cloud", route)) return true;
  return route === "computer" && (has(storageKey("computer", account)) || has(legacyKey(account)));
};

// The prompt belongs to the account (or signed-out device) that asked: agreeing records consent for
// that one, and a sign-out or account switch while it's open declines it, so a request started under
// one account is never sent under another's agreement.
type Asking = { account: string; route: AiConsentRoute; resolve: (agreed: boolean) => void; promise: Promise<boolean> };
let asking: Asking | null = null;
const listeners = new Set<() => void>();
const emit = () => {
  for (const listener of listeners) listener();
};

/** Whether content may go to AI services by `route` (default: through Stella's cloud) without asking. */
export const hasAiConsent = (route: AiConsentRoute = "cloud"): boolean => stored(route);

const settle = (agreed: boolean) => {
  const current = asking;
  if (!current) return;
  if (agreed) {
    const key = storageKey(current.route, current.account);
    agreedThisRun.add(key);
    try {
      localStorage.setItem(key, "1");
    } catch {}
  }
  asking = null;
  emit();
  current.resolve(agreed);
};

subscribeAuthSession(() => {
  if (asking && !getAuthSessionSnapshot().isPending && asking.account !== accountKey()) settle(false);
  emit();
});

export const requestAiConsent = (options: { route?: AiConsentRoute } = {}): Promise<boolean> => {
  const route = options.route ?? "cloud";
  if (stored(route)) return Promise.resolve(true);
  const account = accountKey();
  if (asking?.account === account) {
    if (covers(asking.route, route)) return asking.promise;
    // The sheet on screen doesn't cover this request: it gets its own once that one is agreed to, never
    // a swap of the wording under a tap already on its way.
    return asking.promise.then((agreed) => (agreed ? requestAiConsent(options) : false));
  }
  if (asking) settle(false);
  let resolve!: (agreed: boolean) => void;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  asking = { account, route, resolve, promise };
  emit();
  return promise;
};

export const aiConsent = {
  agree: () => settle(true),
  decline: () => settle(false),
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const readAsking = () => asking !== null;

export const useAiConsentAsking = (): boolean => useSyncExternalStore(subscribe, readAsking, readAsking);

const readRoute = (): AiConsentRoute => asking?.route ?? "cloud";
export const useAiConsentRoute = (): AiConsentRoute => useSyncExternalStore(subscribe, readRoute, readRoute);
