import { useSyncExternalStore } from "react";
import { PAUSED_OUTBOX_PREFIX as OUTBOX_PREFIX } from "@stella/contracts/unsent-messages";
import { uiState } from "@/platform/ui-state";
import { pendingPrompts } from "./conversation-outbox";
import { cloudConversationCacheClient } from "./cloud-conversation-cache-client";
import { forgetNotificationHistory } from "@/features/notifications/notification-store";
import {
  ACTIVE_CONVERSATION_PREFIX,
  LAST_ACCOUNT_SCOPE_KEY,
  OWNER_GENERATION_PREFIX as GENERATION_PREFIX,
  accountScopedKey as scopeKey,
  isAccountScope,
  lastAccountScope,
  readOwnerGeneration,
} from "./cloud-conversation-cache";

export { isAccountScope, lastAccountScope, readOwnerGeneration };

const SIGNED_OUT_SCOPE = "signed-out";
const MAX_WAITING = 20;
export const MAX_WAITING_TEXT = 8_000;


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


export const forgetOwnerResume = (accountScope: string): void => {
  if (!isAccountScope(accountScope)) return;
  uiState.removeItem(scopeKey(GENERATION_PREFIX, accountScope));
  uiState.removeItem(scopeKey(ACTIVE_CONVERSATION_PREFIX, accountScope));
};

/** `atStart`: sent before its chat was open, so it goes out only once the composer's saved attachments are read. */
export type WaitingMessage = { id: string; text: string; createdAtMs: number; conversationId?: string; atStart?: true };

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

export const addWaitingMessage = (
  accountScope: string,
  conversationId: string,
  text: string,
  atStart = false,
): string | null => {
  const trimmed = text.trim();
  if (!isAccountScope(accountScope) || !conversationId || !trimmed || trimmed.length > MAX_WAITING_TEXT) return null;
  const current = waitingMessages(accountScope);
  if (current.length >= MAX_WAITING) return null;
  const id = crypto.randomUUID();
  writeWaiting(accountScope, [
    ...current,
    { id, text: trimmed, createdAtMs: Date.now(), conversationId, ...(atStart && { atStart }) },
  ]);
  return id;
};

export const waitsFor = (message: WaitingMessage, conversationId: string | null): boolean =>
  Boolean(conversationId) && (message.conversationId === undefined || message.conversationId === conversationId);

export const removeWaitingMessage = (accountScope: string, id: string): void => {
  const current = waitingMessages(accountScope);
  const next = current.filter((message) => message.id !== id);
  if (next.length !== current.length) writeWaiting(accountScope, next);
};

/** A chat no message can wait for: with `atStart`, what waits for it goes back into its account's composer instead of out. */
export const FOR_COMPOSER = "composer";

/** Puts `text`, and with `allFromStart` what was sent at the start, behind what already waits for this account's composer: one
 *  entry in all. False if it couldn't be saved. */
export const keepForComposer = (accountScope: string, text: string, allFromStart = false): boolean => {
  const current = waitingMessages(accountScope);
  const moves = (message: WaitingMessage) => message.conversationId === FOR_COMPOSER || (allFromStart && message.atStart === true);
  const texts = [...current.filter(moves).map((message) => message.text), text].filter(Boolean);
  if (!text && current.filter(moves).every((message) => message.conversationId === FOR_COMPOSER)) return true;
  const entry: WaitingMessage = { id: crypto.randomUUID(), text: texts.join("\n\n"), createdAtMs: Date.now(), conversationId: FOR_COMPOSER, atStart: true };
  try {
    writeWaiting(accountScope, [...current.filter((message) => !moves(message)), entry]);
  } catch {
    snapshots.clear();
  }
  return waitingMessages(accountScope).some((message) => message.id === entry.id);
};

/** The saved attachments are read: takes `back` off the list and lets the others go out. */
export const releaseWaitingMessages = (accountScope: string, back: readonly WaitingMessage[]): void => {
  const taken = new Set(back.map((message) => message.id));
  const kept = waitingMessages(accountScope).filter((message) => !taken.has(message.id));
  writeWaiting(accountScope, kept.map(({ atStart: _, ...message }) => message));
};

export const useWaitingMessages = (accountScope: string | null) =>
  useSyncExternalStore(
    subscribe,
    () => waitingMessages(accountScope),
    () => EMPTY,
  );


export const rememberAccountScope = (accountScope: string): void => {
  if (isAccountScope(accountScope) && lastAccountScope() !== accountScope) {
    uiState.setItem(LAST_ACCOUNT_SCOPE_KEY, accountScope);
  }
};

const removeScopedKeys = (keep: string | null, prefixes: readonly string[]) => {
  const keepSuffixes = keep ? new Set([encodeURIComponent(keep)]) : new Set<string>();
  for (const key of uiState.keys()) {
    for (const prefix of prefixes) {
      if (!key.startsWith(prefix)) continue;
      const suffix = key.slice(prefix.length);
      if (!keepSuffixes.has(suffix) && decodeURIComponent(suffix).startsWith("account:")) {
        uiState.removeItem(key);
      }
    }
  }
};

/** Whether messages of this account only wait here: its account doesn't have them. */
export const hasUnsentMessages = (accountScope: string | null): boolean =>
  waitingMessages(accountScope).length > 0 ||
  pendingPrompts.getSnapshot().some((entry) => entry.accountScope === accountScope && entry.send.kind !== "dispatched");

/** `keepUnsent`: messages their account doesn't have yet stay for its next sign-in. */
export const wipeAccountsFromThisComputer = async (
  keep: string | null,
  { keepUnsent = false }: { keepUnsent?: boolean } = {},
): Promise<void> => {
  const leaving = keepUnsent ? lastAccountScope() : null;
  removeScopedKeys(keep, [GENERATION_PREFIX, ACTIVE_CONVERSATION_PREFIX, ...(keepUnsent ? [] : [OUTBOX_PREFIX])]);
  forgetNotificationHistory(keep);
  if (!keep || lastAccountScope() !== keep) uiState.removeItem(LAST_ACCOUNT_SCOPE_KEY);
  if (keep) rememberAccountScope(keep);
  emit();
  pendingPrompts.retainAccountScope(keep ?? leaving ?? SIGNED_OUT_SCOPE);
  await cloudConversationCacheClient.retainAccount(keep ?? SIGNED_OUT_SCOPE);
  if (!keep) await window.desktop?.system.forgetAccountHint?.();
};
