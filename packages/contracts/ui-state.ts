export const UI_STATE_FILE_NAME = "ui-state.json";

export const VIEW_STATE_KEY_PREFIX = "view.";

/** Dispatched on `window` once the chat shell drew its active conversation (also after a host reboot in place). */
export const CHAT_RESTORED_EVENT = "stella:chat-restored";

export type UiStateSnapshot = Record<string, string>;

export type UiStateChanges = Record<string, string | null>;

const MAX_KEY_LENGTH = 1024;

export const sanitizeUiStateChanges = (
  value: unknown,
): UiStateChanges | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const changes: UiStateChanges = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key.length === 0 || key.length > MAX_KEY_LENGTH) continue;
    if (entry === null || typeof entry === "string") {
      changes[key] = entry;
    }
  }
  return changes;
};
