import { uiState } from "@/platform/ui-state";

export const ACTIVE_CONVERSATION_PREFIX = "stella:activeCloudConversationId:";
export const OWNER_GENERATION_PREFIX = "stella:cloudOwnerGeneration:";
export const LAST_ACCOUNT_SCOPE_KEY = "stella:lastAccountScope";
const MAX_ID_LENGTH = 64;
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export const accountScopedKey = (prefix: string, accountScope: string): string =>
  `${prefix}${encodeURIComponent(accountScope)}`;

const storageKey = (accountScope: string): string =>
  accountScopedKey(ACTIVE_CONVERSATION_PREFIX, accountScope);

export const isAccountScope = (scope: string | null | undefined): scope is string =>
  Boolean(scope?.startsWith("account:"));

export const lastAccountScope = (): string | null => {
  const value = uiState.getItem(LAST_ACCOUNT_SCOPE_KEY);
  return isAccountScope(value) ? value : null;
};

export const readOwnerGeneration = (accountScope: string): string | null =>
  isAccountScope(accountScope)
    ? uiState.getItem(accountScopedKey(OWNER_GENERATION_PREFIX, accountScope))
    : null;

const validConversationId = (value: string | null): value is string =>
  Boolean(value && value.length <= MAX_ID_LENGTH && ID_PATTERN.test(value));

export const readActiveCloudConversationIdCache = (
  accountScope: string,
): string | null => {
  if (typeof window === "undefined") return null;
  const value = uiState.getItem(storageKey(accountScope));
  return validConversationId(value) ? value : null;
};

/** The account and chat Stella last showed: what the launch's last frame is a picture of. */
export const lastShownChat = () => {
  const accountScope = lastAccountScope();
  return { accountScope, conversationId: accountScope && readActiveCloudConversationIdCache(accountScope) };
};

/** What of `text` from the launch's last frame was surely typed at this start: what stands behind the saved draft of that
 *  frame's account. Null if that can't be told: the frame can also show words that were deleted since. */
export const typedNow = (draft: string, text: string) => (draft && text.startsWith(draft) ? text.slice(draft.length) : null);

export const writeActiveCloudConversationIdCache = (
  accountScope: string,
  conversationId: string,
): void => {
  if (typeof window === "undefined" || !validConversationId(conversationId)) {
    return;
  }
  uiState.setItem(storageKey(accountScope), conversationId);
};

