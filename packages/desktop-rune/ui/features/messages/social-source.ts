import { useEffect, useState } from "react";
import type { CallArgs, CallName, CallResult } from "@stella/contracts/backend/api";
import type { SocialContact, SocialInbox, SocialThread } from "@stella/contracts/backend/social";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendView, useLocalOwnerMode } from "@/platform/backend/use-backend-view";

type SocialCallName = Extract<CallName, `social.${string}`>;

/** The account's Messages inbox (`social.inbox`, live). */
export function useSocialInbox(): SocialInbox | undefined {
  return useBackendView("social.inbox", {}).value;
}

/** Friends and blocked people (`social.contacts`, live). */
export function useSocialContacts(): { friends: SocialContact[]; blocked: SocialContact[] } | undefined {
  return useBackendView("social.contacts", {}).value;
}

/** One conversation's newest messages, the people in them and who is typing (`social.thread`, live). */
export function useSocialThread(conversationId: string | null): SocialThread | undefined {
  const state = useBackendView("social.thread", conversationId ? { conversationId } : "skip");
  return state.value?.conversation?.id === conversationId ? state.value : undefined;
}

/** Messages needs a Stella account; a local-only desktop has none. */
export const useSocialAvailable = (): boolean => !useLocalOwnerMode();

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