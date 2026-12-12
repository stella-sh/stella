import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CallArgs, CallName, CallResult } from "@stella/contracts/backend/api";
import type { SocialActivity, SocialContact, SocialInbox, SocialPerson, SocialThread } from "@stella/contracts/backend/social";
import { backendClient } from "@/platform/backend/backend-client";
import { messagesOwner, messagesSignedOut, subscribeMessagesOwner } from "./messages-owner";
import { useAuthBootstrapState } from "@/global/auth/BackendAuthProvider";
import { useBackendAccountEpoch, useBackendView } from "@/platform/backend/use-backend-view";

type SocialCallName = Extract<CallName, `social.${string}`>;

const INBOX_KEY = "stella.messages.inbox";
const storage = (): Storage | null => (typeof window === "undefined" ? null : window.localStorage);
let storedInbox: { owner: string; inbox: SocialInbox } | null = (() => {
  try {
    const raw = storage()?.getItem(INBOX_KEY);
    return raw ? (JSON.parse(raw) as { owner: string; inbox: SocialInbox }) : null;
  } catch {
    return null;
  }
})();
let inboxWrite: ReturnType<typeof setTimeout> | undefined;

function rememberInbox(inbox: SocialInbox, owner: string): void {
  if (storedInbox?.inbox === inbox) return;
  storedInbox = { owner, inbox };
  clearTimeout(inboxWrite);
  inboxWrite = setTimeout(() => {
    try {
      if (storedInbox?.owner === owner && owner === messagesOwner()) storage()?.setItem(INBOX_KEY, JSON.stringify(storedInbox));
    } catch {
      /* a full store only costs the instant list at the next launch */
    }
  }, 1_000);
}

const storedInboxFor = (owner: string) => owner === storedInbox?.owner ? storedInbox.inbox : undefined;

const RETAINED_THREADS = 4;
const retainedThreads = new Map<string, () => void>();

/** Keeps the last few opened conversations subscribed, so switching back draws them in the first frame and they stay current meanwhile. */
function retainThread(conversationId: string): void {
  const held = retainedThreads.get(conversationId);
  retainedThreads.delete(conversationId);
  retainedThreads.set(conversationId, held ?? backendClient.watch("social.thread", { conversationId, activity: false }, () => {}, () => {}));
  for (const [id, stop] of retainedThreads) {
    if (retainedThreads.size <= RETAINED_THREADS) break;
    retainedThreads.delete(id);
    stop();
  }
}

const PREFETCHED_THREADS = 3;
const prefetchedThreads = new Map<string, () => void>();

/** Starts loading a conversation the pointer is on, so a click usually finds its messages already here. Kept apart from the opened ones, so passing over rows never pushes those out. */
export function prefetchThread(conversationId: string): void {
  if (!messagesOwner() || retainedThreads.has(conversationId) || prefetchedThreads.has(conversationId)) return;
  prefetchedThreads.set(conversationId, backendClient.watch("social.thread", { conversationId, activity: false }, () => {}, () => {}));
  for (const [id, stop] of prefetchedThreads) {
    if (prefetchedThreads.size <= PREFETCHED_THREADS) break;
    prefetchedThreads.delete(id);
    stop();
  }
}

let lastOwner: string | null = null;
const ownerChanged = () => {
  const owner = messagesOwner();
  if (owner !== lastOwner) {
    lastOwner = owner;
    for (const stop of [...retainedThreads.values(), ...prefetchedThreads.values()]) stop();
    retainedThreads.clear();
    prefetchedThreads.clear();
    forgetAttachmentUrls();
    forgetFocus();
  }
  if (storedInbox && (messagesSignedOut() || (owner !== null && owner !== storedInbox.owner))) {
    storedInbox = null;
    clearTimeout(inboxWrite);
    try {
      storage()?.removeItem(INBOX_KEY);
    } catch {
      /* nothing stored to clear */
    }
  }
};
subscribeMessagesOwner(ownerChanged);
queueMicrotask(ownerChanged);

/** A stored list is only a speed-up after the session and backend agree on the owner. */
export function useSocialInbox(): SocialInbox | undefined {
  const owner = useSyncExternalStore(subscribeMessagesOwner, messagesOwner);
  const live = useBackendView("social.inbox", owner ? {} : "skip").value;
  useEffect(() => {
    if (live && owner && owner === messagesOwner()) rememberInbox(live, owner);
  }, [live, owner]);
  return owner ? (live ?? storedInboxFor(owner)) : undefined;
}

/** Select without carrying the previous account's selected value into even one render. */
export function useSocialInboxValue<T>(pick: (inbox: SocialInbox | undefined) => T): T {
  const owner = useSyncExternalStore(subscribeMessagesOwner, messagesOwner);
  const epoch = useBackendAccountEpoch();
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const known = () => owner ? (backendClient.peek("social.inbox", {})?.value ?? storedInboxFor(owner)) : undefined;
  const [held, setHeld] = useState(() => ({ owner, epoch, value: pick(known()) }));
  useEffect(() => {
    const update = (inbox: SocialInbox | undefined) => {
      const value = pickRef.current(inbox);
      setHeld((before) => before.owner === owner && before.epoch === epoch && Object.is(before.value, value) ? before : { owner, epoch, value });
    };
    update(known());
    if (owner) return backendClient.watch("social.inbox", {}, update, () => {});
  }, [owner, epoch]);
  return owner && held.epoch === epoch && held.owner === owner ? held.value : pick(known());
}

/** Why the inbox couldn't load, while it has nothing to show: "signedOut" when the session lapsed, else "failed". */
export function useSocialInboxProblem(): "signedOut" | "failed" | null {
  const state = useBackendView("social.inbox", useSocialAvailable() ? {} : "skip");
  const lapsed = useAuthBootstrapState().status === "reauth_required";
  if (lapsed) return "signedOut";
  if (state.value !== undefined || state.status !== "error") return null;
  return state.error.code === "UNAUTHENTICATED" ? "signedOut" : "failed";
}

/** Friends and blocked people (`social.contacts`, live). */
export function useSocialContacts(): { friends: SocialContact[]; blocked: SocialContact[] } | undefined {
  const available = useSocialAvailable();
  const state = useBackendView("social.contacts", available ? {} : "skip");
  return available ? state.value : undefined;
}

/** One conversation's newest messages and the people in them (`social.thread`, live). Typing and Stella activity come from `useSocialActivity`, so they don't re-send the thread. */
export function useSocialThread(conversationId: string | null): SocialThread | undefined {
  const available = useSocialAvailable();
  const state = useBackendView("social.thread", conversationId && available ? { conversationId, activity: false } : "skip");
  useEffect(() => {
    if (conversationId && available && messagesOwner()) retainThread(conversationId);
  }, [conversationId, available]);
  return available && state.value?.conversation?.id === conversationId ? state.value : undefined;
}

/** Who is typing in a conversation, and whose Stella is working on a reply there (`social.activity`, live). */
export function useSocialActivity(conversationId: string): { activity: SocialActivity[]; people: Record<string, SocialPerson> } | undefined {
  const available = useSocialAvailable();
  const state = useBackendView("social.activity", available ? { conversationId } : "skip");
  return available ? state.value : undefined;
}

/** Messages needs a signed-in Stella account: a local-only desktop, a signed-out one or a trial without an account has none. */
export function useSocialAvailable(): boolean {
  return useSyncExternalStore(subscribeMessagesOwner, messagesOwner) !== null;
}

export function socialCall<K extends SocialCallName>(name: K, args: CallArgs<K>): Promise<CallResult<K>> {
  return backendClient.call(name, args);
}

const REFRESH_EARLY_MS = 60_000;
const URLS_KEPT = 400;
type SignedAttachment = CallResult<"social.attachmentUrl">;
const urls = new Map<string, SignedAttachment>();
const pending = new Map<string, Promise<SignedAttachment | undefined>>();

/** Drops every held attachment URL (another account signed in). */
export function forgetAttachmentUrls(): void {
  urls.clear();
  pending.clear();
}

const keep = (key: string, signed: SignedAttachment) => {
  urls.delete(key);
  urls.set(key, signed);
  if (urls.size <= URLS_KEPT) return;
  const now = Date.now();
  for (const [k, v] of urls) if (v.expiresAt <= now || urls.size > URLS_KEPT) urls.delete(k);
};

/**
 * A short-lived URL for an attachment, minted per member and reused until shortly before it expires. `thumb` asks for the
 * server's small copy of a picture; the answer says when it is the original instead (not a picture, or none could be made).
 */
export function signedAttachment(conversationId: string, attachmentId: string, variant?: "thumb"): Promise<SignedAttachment | undefined> {
  const owner = messagesOwner();
  if (!owner) return Promise.resolve(undefined);
  const key = `${variant ?? "original"}:${attachmentId}`;
  const held = urls.get(key);
  if (held && held.expiresAt - REFRESH_EARLY_MS > Date.now()) return Promise.resolve(held);
  const inflight = pending.get(key);
  if (inflight) return inflight;
  const request = socialCall("social.attachmentUrl", { conversationId, attachmentId, ...(variant ? { variant } : {}) })
    .then((r) => {
      if (pending.get(key) !== request || messagesOwner() !== owner) return undefined;
      keep(key, r);
      return r;
    })
    .catch(() => undefined)
    .finally(() => { if (pending.get(key) === request) pending.delete(key); });
  pending.set(key, request);
  return request;
}

export const attachmentUrl = (conversationId: string, attachmentId: string): Promise<string | undefined> => signedAttachment(conversationId, attachmentId).then((r) => r?.url);

export function useAttachmentSource(conversationId: string, attachmentId: string | null): string | undefined {
  const owner = useSyncExternalStore(subscribeMessagesOwner, messagesOwner);
  const epoch = useBackendAccountEpoch();
  const key = owner && attachmentId ? `${epoch}:${conversationId}:${attachmentId}` : null;
  const [held, setHeld] = useState<{ key: string; url: string } | null>(null);
  useEffect(() => {
    if (!key || !attachmentId) return;
    let live = true;
    void attachmentUrl(conversationId, attachmentId).then((url) => {
      if (live && url) setHeld({ key, url });
    });
    return () => { live = false; };
  }, [key, conversationId, attachmentId]);
  if (!key) return undefined;
  const cached = urls.get(`original:${attachmentId}`);
  return held?.key === key ? held.url : cached && cached.expiresAt > Date.now() ? cached.url : undefined;
}

export const newClientId = () => `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** One clientId per user action, kept while the call fails so pressing again after a lost reply returns the first result instead of making a second one. */
export function useActionClientId() {
  const pending = useRef<string | null>(null);
  return useMemo(
    () => ({
      async once<T>(call: (clientId: string) => Promise<T>): Promise<T> {
        pending.current ??= newClientId();
        const result = await call(pending.current);
        pending.current = null;
        return result;
      },
    }),
    [],
  );
}

/**
 * Which conversation this device tells the backend it has open (`social.focus`), which keeps a Team channel delivering
 * live messages here. One holder at a time; calls go out in order, so a release can never land after the next hold; a
 * release waits a moment, so a view that remounts on the same conversation keeps it without a gap.
 */
const FOCUS_RENEW_MS = 40_000;
const FOCUS_RELEASE_MS = 400;
let focusHolder: { token: number; conversationId: string } | null = null;
let focusTokens = 0;
let focusQueue: Promise<unknown> = Promise.resolve();
let focusTimer: ReturnType<typeof setInterval> | null = null;
let focusSent: string | null = null;

function sendFocus(renew: boolean): void {
  focusQueue = focusQueue.then(async () => {
    const want = focusHolder?.conversationId ?? null;
    if (!renew && want === focusSent) return;
    if (want === null && focusSent === null) return;
    focusSent = want;
    await socialCall("social.focus", { conversationId: want }).catch(() => {});
  });
}

export function holdFocus(conversationId: string): () => void {
  const token = ++focusTokens;
  const same = focusHolder?.conversationId === conversationId;
  focusHolder = { token, conversationId };
  if (!same) sendFocus(false);
  if (focusTimer === null) focusTimer = setInterval(() => sendFocus(true), FOCUS_RENEW_MS);
  return () => {
    setTimeout(() => {
      if (focusHolder?.token !== token) return;
      focusHolder = null;
      if (focusTimer !== null) clearInterval(focusTimer);
      focusTimer = null;
      sendFocus(false);
    }, FOCUS_RELEASE_MS);
  };
}

/** Another account signed in: the next hold starts from nothing. */
export function forgetFocus(): void {
  focusHolder = null;
  if (focusTimer !== null) clearInterval(focusTimer);
  focusTimer = null;
  focusSent = null;
}