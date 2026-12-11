import { isDisplayPayload, type DisplayPayload } from "./desktop/display-payload";

/**
 * What the account opened most recently (files, Drive files, Views and Apps), newest first in the desktop's Files
 * popover. Kept in the account's view storage under a reserved id, one key per item, so every device of the account
 * sees and adds to the same list (and a signed-out computer keeps its own in its local store).
 *
 * A View or App is named by its index id (`<conversationId>/<slug>`) and opens from the index on any device; a Drive file
 * opens by its Drive path anywhere; any other file is a path on the computer that opened it (`device`), shown only there.
 */
export const RECENTLY_OPENED_VIEW_ID = "stella:account/recently-opened";

/** How many items the account keeps (older ones are cleared as new ones arrive); a handful is shown. */
export const RECENTLY_OPENED_KEEP = 40;

/** Larger payloads aren't kept (a record must stay small: KEEP of them fit the view's storage many times over). */
export const RECENTLY_OPENED_PAYLOAD_MAX_BYTES = 4_000;

export type RecentlyOpenedRecord = {
  /** When it was opened (ms). */
  at: number;
  title: string;
  payload: DisplayPayload;
  /** The device that opened it. */
  device?: string;
  /** The View's or App's index id. */
  view?: string;
};

export const recentlyOpenedRecordOf = (value: unknown): RecentlyOpenedRecord | null => {
  const record = value as Partial<RecentlyOpenedRecord> | null;
  if (!record || typeof record !== "object") return null;
  const { at, title, payload, device, view } = record;
  if (typeof at !== "number" || !Number.isFinite(at) || typeof title !== "string" || !isDisplayPayload(payload)) return null;
  return {
    at,
    title,
    payload,
    ...(typeof device === "string" && device ? { device } : {}),
    ...(typeof view === "string" && view ? { view } : {}),
  };
};