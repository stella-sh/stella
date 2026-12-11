import { useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";
import { pendingPrompts } from "./conversation-outbox";
import { cloudConversationCacheClient } from "./cloud-conversation-cache-client";
import { forgetNotificationHistory } from "@/features/notifications/notification-store";

const GENERATION_PREFIX = "stella:cloudOwnerGeneration:";
const OUTBOX_PREFIX = "stella:paused-outbox:";
const ACTIVE_CONVERSATION_PREFIX = "stella:activeCloudConversationId:";
const LAST_ACCOUNT_SCOPE_KEY = "stella:lastAccountScope";
const SIGNED_OUT_SCOPE = "signed-out";
const MAX_WAITING = 20;
/** The longest message that can wait for sign-in; a longer one stays in the composer. */
export const MAX_WAITING_TEXT = 8_000;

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

/**
 * A text-only message sent while the account's sign-in is paused, kept to send once it signs in
 * again, and only into the chat it was written in (`conversationId`). Rows saved before that field
 * existed have none and go to the chat open then, as they always did.
 */
export type WaitingMessage = { id: string; text: string; createdAtMs: number; conversationId?: string };

const EMPTY: readonly WaitingMessage[] = Object.freeze([]);
const snapshots = new Map<string, readonly WaitingMessage[]>();
const listeners = new Set<() => void>();
const OUTBOX_EVENT = "stella:paused-outbox-changed";

const parseWaiting = (raw: string | null): readonly WaitingMessage[] => {
  if (!raw) return EMPTY;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return EMPTY;
    const messages = parsed.filter(
      (entry): entry is WaitingMessage =>
        Boolean(entry) &&
        typeof entry.id === "string" &&
        typeof entry.text === "string" &&
        typeof entry.createdAtMs === "number" &&
        (entry.conversationId === undefined || typeof entry.conversationId === "string"),
    );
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

/** Keeps the text as typed or refuses it: never shortened. */
export const addWaitingMessage = (
  accountScope: string,
  conversationId: string,
  text: string,
): boolean => {
  const trimmed = text.trim();
  if (!isAccountScope(accountScope) || !conversationId || !trimmed || trimmed.length > MAX_WAITING_TEXT) return false;
  const current = waitingMessages(accountScope);
  if (current.length >= MAX_WAITING) return false;
  writeWaiting(accountScope, [
    ...current,
    { id: crypto.randomUUID(), text: trimmed, createdAtMs: Date.now(), conversationId },
  ]);
  return true;
};

/** Whether a waiting message goes into this chat. */
export const waitsFor = (message: WaitingMessage, conversationId: string | null): boolean =>
  Boolean(conversationId) && (message.conversationId === undefined || message.conversationId === conversationId);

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
  forgetNotificationHistory(keep);
  if (!keep || lastAccountScope() !== keep) uiState.removeItem(LAST_ACCOUNT_SCOPE_KEY);
  if (keep) rememberAccountScope(keep);
  emit();
  pendingPrompts.retainAccountScope(keep ?? SIGNED_OUT_SCOPE);
  await cloudConversationCacheClient.retainAccount(keep ?? SIGNED_OUT_SCOPE);
  if (!keep) await window.desktop?.system.forgetAccountHint?.();
};
