import { useEffect, useMemo, useRef, useState } from "react";
import type { CallArgs, CallName, CallResult } from "@stella/contracts/backend/api";
import type { SocialContact, SocialInbox, SocialThread } from "@stella/contracts/backend/social";
import { backendClient } from "@/platform/backend/backend-client";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useAuthBootstrapState } from "@/global/auth/BackendAuthProvider";
import { useBackendAccountEpoch, useBackendView, useLocalOwnerMode } from "@/platform/backend/use-backend-view";

type SocialCallName = Extract<CallName, `social.${string}`>;

/** The account's Messages inbox (`social.inbox`, live). */
export function useSocialInbox(): SocialInbox | undefined {
  return useBackendView("social.inbox", useSocialAvailable() ? {} : "skip").value;
}

/** One value picked from the inbox, so a component re-renders only when that value changes, not on every inbox update. `pick` must return a primitive (or a value kept the same while unchanged). Watches nothing while Messages can't be used. */
export function useSocialInboxValue<T>(pick: (inbox: SocialInbox | undefined) => T): T {
  const available = useSocialAvailable();
  const epoch = useBackendAccountEpoch();
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const [value, setValue] = useState(() => pick(available ? backendClient.peek("social.inbox", {})?.value : undefined));
  useEffect(() => {
    if (!available) {
      setValue(() => pickRef.current(undefined));
      return;
    }
    setValue(() => pickRef.current(backendClient.peek("social.inbox", {})?.value));
    return backendClient.watch("social.inbox", {}, (inbox) => setValue(() => pickRef.current(inbox)), () => {});
  }, [available, epoch]);
  return value;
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
  return useBackendView("social.contacts", useSocialAvailable() ? {} : "skip").value;
}

/** One conversation's newest messages, the people in them and who is typing (`social.thread`, live). */
export function useSocialThread(conversationId: string | null): SocialThread | undefined {
  const available = useSocialAvailable();
  const state = useBackendView("social.thread", conversationId && available ? { conversationId } : "skip");
  return state.value?.conversation?.id === conversationId ? state.value : undefined;
}

/** Messages needs a signed-in Stella account: a local-only desktop, a signed-out one or a trial without an account has none. */
export function useSocialAvailable(): boolean {
  const localOwner = useLocalOwnerMode();
  const { hasConnectedAccount, isLoading } = useAuthSessionState();
  return !localOwner && (hasConnectedAccount || isLoading);
}

export function socialCall<K extends SocialCallName>(name: K, args: CallArgs<K>): Promise<CallResult<K>> {
  return backendClient.call(name, args);
}

const REFRESH_EARLY_MS = 60_000;
const urls = new Map<string, { url: string; expiresAt: number }>();
const pending = new Map<string, Promise<string | undefined>>();

/** A short-lived URL for an attachment, minted per member and reused until shortly before it expires. */
export function attachmentUrl(conversationId: string, attachmentId: string): Promise<string | undefined> {
  const held = urls.get(attachmentId);
  if (held && held.expiresAt - REFRESH_EARLY_MS > Date.now()) return Promise.resolve(held.url);
  const inflight = pending.get(attachmentId);
  if (inflight) return inflight;
  const request = socialCall("social.attachmentUrl", { conversationId, attachmentId })
    .then((r) => {
      urls.set(attachmentId, r);
      return r.url;
    })
    .catch(() => undefined)
    .finally(() => pending.delete(attachmentId));
  pending.set(attachmentId, request);
  return request;
}

export function useAttachmentSource(conversationId: string, attachmentId: string | null): string | undefined {
  const held = attachmentId ? urls.get(attachmentId) : undefined;
  const [url, setUrl] = useState<string | undefined>(held && held.expiresAt > Date.now() ? held.url : undefined);
  useEffect(() => {
    if (!attachmentId) return;
    let live = true;
    void attachmentUrl(conversationId, attachmentId).then((next) => {
      if (live && next) setUrl(next);
    });
    return () => {
      live = false;
    };
  }, [conversationId, attachmentId]);
  return url;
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
