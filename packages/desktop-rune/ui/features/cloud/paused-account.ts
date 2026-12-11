import { useMemo, useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";
import type { ChatContext } from "@/shared/types/desktop";
import type { MessageMetadata } from "@/features/chat/lib/event-transforms";
import { pendingPrompts } from "./conversation-outbox";
import { browserAttachmentUploads } from "./browser-chat-attachments";
import { cloudConversationCacheClient } from "./cloud-conversation-cache-client";
import { forgetNotificationHistory } from "@/features/notifications/notification-store";

const GENERATION_PREFIX = "stella:cloudOwnerGeneration:";
const OUTBOX_PREFIX = "stella:paused-outbox:";
const ACTIVE_CONVERSATION_PREFIX = "stella:activeCloudConversationId:";
const LAST_ACCOUNT_SCOPE_KEY = "stella:lastAccountScope";
const SIGNED_OUT_SCOPE = "signed-out";
const MAX_WAITING = 20;
const MAX_ENTRY_BYTES = 512_000;

const scopeKey = (prefix: string, accountScope: string) =>
  `${prefix}${encodeURIComponent(accountScope)}`;

export const isAccountScope = (scope: string | null | undefined): scope is string =>
  Boolean(scope?.startsWith("account:"));

export const rememberOwnerGeneration = (
  accountScope: string,
  ownerGeneration: string,
): void => {
  if (!isAccountScope(accountScope) || !ownerGeneration) return;
  const key = scopeKey(GENERATION_PREFIX, accountScope);
  const previous = uiState.getItem(key);
  if (previous === ownerGeneration) return;
  if (previous) uiState.removeItem(scopeKey(ACTIVE_CONVERSATION_PREFIX, accountScope));
  uiState.setItem(key, ownerGeneration);
};

export const readOwnerGeneration = (accountScope: string): string | null =>
  isAccountScope(accountScope)
    ? uiState.getItem(scopeKey(GENERATION_PREFIX, accountScope))
    : null;

export const forgetOwnerResume = (accountScope: string): void => {
  if (!isAccountScope(accountScope)) return;
  uiState.removeItem(scopeKey(GENERATION_PREFIX, accountScope));
  uiState.removeItem(scopeKey(ACTIVE_CONVERSATION_PREFIX, accountScope));
};

/** A send made while the account needed signing in again, kept whole until it can go to the chat it was written in. */
export type WaitingMessage = {
  id: string;
  text: string;
  createdAtMs: number;
  /** Null only for messages kept before chats were remembered: they go to the open chat. */
  conversationId: string | null;
  selectedText: string | null;
  chatContext: ChatContext | null;
  metadata?: MessageMetadata;
};

const EMPTY: readonly WaitingMessage[] = Object.freeze([]);
const snapshots = new Map<string, readonly WaitingMessage[]>();
const listeners = new Set<() => void>();
const OUTBOX_EVENT = "stella:paused-outbox-changed";

const parseWaiting = (raw: string | null): readonly WaitingMessage[] => {
  if (!raw) return EMPTY;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return EMPTY;
    const messages = parsed.flatMap((entry): WaitingMessage[] => {
      if (
        !entry ||
        typeof entry.id !== "string" ||
        typeof entry.text !== "string" ||
        typeof entry.createdAtMs !== "number"
      ) {
        return [];
      }
      const objectOrNull = (value: unknown) =>
        value && typeof value === "object" ? value : null;
      return [
        {
          id: entry.id,
          text: entry.text,
          createdAtMs: entry.createdAtMs,
          conversationId:
            typeof entry.conversationId === "string" ? entry.conversationId : null,
          selectedText:
            typeof entry.selectedText === "string" ? entry.selectedText : null,
          chatContext: objectOrNull(entry.chatContext) as ChatContext | null,
          ...(objectOrNull(entry.metadata)
            ? { metadata: entry.metadata as MessageMetadata }
            : {}),
        },
      ];
    });
    return messages.length ? Object.freeze(messages) : EMPTY;
  } catch {
    return EMPTY;
  }
};

const emit = () => {
  snapshots.clear();
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const stopExternal = uiState.onExternalChange(emit);
  return () => {
    listeners.delete(listener);
    stopExternal();
  };
};

export const waitingMessages = (
  accountScope: string | null,
): readonly WaitingMessage[] => {
  if (!isAccountScope(accountScope)) return EMPTY;
  const cached = snapshots.get(accountScope);
  if (cached) return cached;
  const next = parseWaiting(uiState.getItem(scopeKey(OUTBOX_PREFIX, accountScope)));
  snapshots.set(accountScope, next);
  return next;
};

const writeWaiting = (accountScope: string, messages: readonly WaitingMessage[]) => {
  const key = scopeKey(OUTBOX_PREFIX, accountScope);
  if (messages.length) uiState.setItem(key, JSON.stringify(messages));
  else uiState.removeItem(key);
  emit();
  window.dispatchEvent(new Event(OUTBOX_EVENT));
};

export type WaitingMessageDraft = Omit<WaitingMessage, "id" | "createdAtMs">;

export type AddWaitingResult = "queued" | "empty" | "full" | "too-large";

export const addWaitingMessage = (
  accountScope: string,
  draft: WaitingMessageDraft,
): AddWaitingResult => {
  if (!isAccountScope(accountScope)) return "empty";
  const message: WaitingMessage = {
    id: crypto.randomUUID(),
    createdAtMs: Date.now(),
    ...draft,
    text: draft.text.trim(),
  };
  if (!message.text && !message.selectedText && !message.chatContext) return "empty";
  const current = waitingMessages(accountScope);
  if (current.length >= MAX_WAITING) return "full";
  if (new TextEncoder().encode(JSON.stringify(message)).length > MAX_ENTRY_BYTES) {
    return "too-large";
  }
  try {
    writeWaiting(accountScope, [...current, message]);
  } catch {
    return "too-large";
  }
  return "queued";
};

export const removeWaitingMessage = (accountScope: string, id: string): void => {
  const current = waitingMessages(accountScope);
  const next = current.filter((message) => message.id !== id);
  if (next.length !== current.length) writeWaiting(accountScope, next);
};

export const useWaitingMessages = (accountScope: string | null) =>
  useSyncExternalStore(
    subscribe,
    () => waitingMessages(accountScope),
    () => EMPTY,
  );

/** What waits for this chat: its own messages, and any kept before chats were remembered. */
export const useWaitingMessagesFor = (
  accountScope: string | null,
  conversationId: string | null,
): readonly WaitingMessage[] => {
  const all = useWaitingMessages(accountScope);
  return useMemo(() => {
    const mine = all.filter(
      (message) =>
        message.conversationId === null || message.conversationId === conversationId,
    );
    return mine.length === all.length ? all : mine;
  }, [all, conversationId]);
};

export const lastAccountScope = (): string | null => {
  const value = uiState.getItem(LAST_ACCOUNT_SCOPE_KEY);
  return isAccountScope(value) ? value : null;
};

export const rememberAccountScope = (accountScope: string): void => {
  if (isAccountScope(accountScope) && lastAccountScope() !== accountScope) {
    uiState.setItem(LAST_ACCOUNT_SCOPE_KEY, accountScope);
  }
};

const removeScopedKeys = (keep: string | null) => {
  const keepSuffixes = keep ? new Set([encodeURIComponent(keep)]) : new Set<string>();
  for (const key of uiState.keys()) {
    for (const prefix of [GENERATION_PREFIX, OUTBOX_PREFIX, ACTIVE_CONVERSATION_PREFIX]) {
      if (!key.startsWith(prefix)) continue;
      const suffix = key.slice(prefix.length);
      if (!keepSuffixes.has(suffix) && decodeURIComponent(suffix).startsWith("account:")) {
        uiState.removeItem(key);
      }
    }
  }
};

export const wipeAccountsFromThisComputer = async (
  keep: string | null,
): Promise<void> => {
  removeScopedKeys(keep);
  // Their unsent picks too, with the copies a phone staged for them.
  browserAttachmentUploads.retainAccount(keep);
  forgetNotificationHistory(keep);
  if (!keep || lastAccountScope() !== keep) uiState.removeItem(LAST_ACCOUNT_SCOPE_KEY);
  if (keep) rememberAccountScope(keep);
  emit();
  pendingPrompts.retainAccountScope(keep ?? SIGNED_OUT_SCOPE);
  await cloudConversationCacheClient.retainAccount(keep ?? SIGNED_OUT_SCOPE);
  if (!keep) await window.desktop?.system.forgetAccountHint?.();
};
