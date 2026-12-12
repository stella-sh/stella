/** Stella Views' `stella.ask`: a one-shot answer from Stella's model, for any device's views host. */
export const VIEW_ASK_LIMITS = {
  maxPromptChars: 32_000,
  maxSystemChars: 8_000,
  maxOutputTokens: 2_000,
  timeoutMs: 60_000,
  perHour: 120,
} as const;

/** Images one `stella.ask` may look at (each decoded; data URIs, https URLs and `stella://drive` files). */
export const VIEW_ASK_IMAGE_LIMITS = {
  maxImages: 6,
  maxImageBytes: 5 * 1024 * 1024,
  maxTotalBytes: 12 * 1024 * 1024,
} as const;

/**
 * `stella.ask` from a browser or phone: `POST VIEW_ASK_PATH` with a `ViewAskRequest` (signed in, as for
 * RPC) answers with newline-delimited JSON `ViewAskEvent`s: deltas as the model writes, then one
 * `done` or `error`. One route for every ask, streamed or not, with or without images.
 */
export const VIEW_ASK_PATH = "/api/views/ask";

/**
 * The Drive folder views keep files in (`stella.keepFile` writes `Views/<view>/…`). It is the only
 * part of the Drive a view reaches: `ask` shows the model images from it and `removeFile` deletes
 * from it, never the user's other Drive files.
 */
export const VIEW_DRIVE_ROOT = "Views";

/**
 * A Drive path inside `Views/`, normalised as the Drive normalises paths (backslashes, empty
 * segments), or null for any path outside it (or with `.`/`..`), so both ends agree on what's in.
 */
export const viewDrivePath = (path: string): string | null => {
  const segments = path.trim().replaceAll("\\", "/").split("/").filter(Boolean);
  if (segments.length < 2 || segments[0] !== VIEW_DRIVE_ROOT) return null;
  if (segments.some((segment) => segment === "." || segment === ".." || segment === ".stella")) return null;
  return segments.join("/");
};

/** An image the backend reads for an ask: bytes the device has, or a URL (https, or a `stella://drive/Views/…` file a view kept). */
export type ViewAskImage = { data: string; mimeType: string } | { url: string };

export type ViewAskRequest = { prompt: string; system?: string; images?: ViewAskImage[] };

export type ViewAskEvent = { t: "delta"; d: string } | { t: "done"; text: string; model: string } | { t: "error"; code: string; message: string };

/** Biggest `ViewAskRequest` body the backend takes. */
export const VIEW_ASK_MAX_BODY_BYTES =
  Math.ceil((VIEW_ASK_IMAGE_LIMITS.maxTotalBytes * 4) / 3) + (VIEW_ASK_LIMITS.maxPromptChars + VIEW_ASK_LIMITS.maxSystemChars) * 4 + 64 * 1024;

/** A chat turn a view sent (`stella.send`) carries `trigger: { kind: VIEW_SEND_TRIGGER, source: <view title> }`. */
export const VIEW_SEND_TRIGGER = "view";

/** Display only. View-authored labels are plain text, never a prompt or proof of permission. */
export type ViewAction = { title: string; label?: string };

const shortLabel = (value: unknown): string => {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const text = value.slice(0, 512).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim();
  const chars = Array.from(text);
  return chars.length > 36 ? `${chars.slice(0, 35).join("").trimEnd()}…` : text;
};

export const readViewAction = (context: unknown): ViewAction | undefined => {
  const action = (context as { viewAction?: { title?: unknown; label?: unknown } } | null)?.viewAction;
  const title = shortLabel(action?.title);
  if (!title) return undefined;
  const label = shortLabel(action?.label);
  return label && label !== title ? { title, label } : { title };
};

/** The view a chat turn came from, when a view sent it. */
export const viewSendSource = (metadata: unknown): string | null => {
  const trigger = (metadata as { trigger?: { kind?: unknown; source?: unknown } } | null | undefined)?.trigger;
  if (trigger?.kind !== VIEW_SEND_TRIGGER) return null;
  return typeof trigger.source === "string" && trigger.source.trim() ? trigger.source.trim().slice(0, 120) : "a view";
};

/**
 * Stella Views' `fetch` on the web, relayed by Stella's backend (`views.fetch`): a browser can't
 * read a site that doesn't send CORS headers, while the desktop and phone fetch with no CORS at all.
 * The relay reaches the public internet only (every hop and redirect checked), never forwards Stella's
 * own credentials or cookies, and answers with the same shape a view's `fetch` gets everywhere.
 */
export const VIEW_FETCH_LIMITS = {
  maxRequestBodyBytes: 512 * 1024,
  maxResponseBytes: 8 * 1024 * 1024,
  timeoutMs: 30_000,
  maxRedirects: 10,
  maxHeaders: 64,
  /** Per account. */
  perMinute: 120,
  perHour: 2_000,
  /** Per view (as the asking device names it), within the account's limit. */
  perViewPerMinute: 60,
} as const;

export type ViewFetchArgs = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** The asking view (its session id on that device), for the per-view limit. */
  viewId?: string;
};

export type ViewFetchResult = { status: number; statusText: string; headers: Record<string, string>; url: string; body: string };

export type ViewCalls = {
  "views.ask": {
    args: { prompt: string; system?: string };
    result: { text: string; model: string };
  };
  /** A web view's `fetch`, relayed (VIEW_FETCH_LIMITS). */
  "views.fetch": { args: ViewFetchArgs; result: ViewFetchResult };
  /** Counts one relayed fetch against the account's and the view's limits (the relay asks before each fetch). */
  "views.reserveFetch": { args: { viewId?: string }; result: { ok: true } };
};
