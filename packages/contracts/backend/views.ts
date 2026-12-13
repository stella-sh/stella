export const VIEW_ASK_LIMITS = {
  maxPromptChars: 32_000,
  maxSystemChars: 8_000,
  maxOutputTokens: 2_000,
  timeoutMs: 60_000,
  perHour: 120,
} as const;

export const VIEW_ASK_IMAGE_LIMITS = {
  maxImages: 6,
  maxImageBytes: 5 * 1024 * 1024,
  maxTotalBytes: 12 * 1024 * 1024,
} as const;

export const VIEW_ASK_PATH = "/api/views/ask";

/**
 * The Drive folder views keep files in (`stella.keepFile` writes `Views/<view>/…`). It is the only
 * part of the Drive a view reaches: `ask` shows the model images from it and `removeFile` deletes
 * from it, never the user's other Drive files.
 */
export const VIEW_DRIVE_ROOT = "Views";

export const viewDrivePath = (path: string): string | null => {
  const segments = path.trim().replaceAll("\\", "/").split("/").filter(Boolean);
  if (segments.length < 2 || segments[0] !== VIEW_DRIVE_ROOT) return null;
  if (segments.some((segment) => segment === "." || segment === ".." || segment === ".stella")) return null;
  return segments.join("/");
};

export type ViewAskImage = { data: string; mimeType: string } | { url: string };

export type ViewAskRequest = { prompt: string; system?: string; images?: ViewAskImage[] };

export type ViewAskEvent = { t: "delta"; d: string } | { t: "done"; text: string; model: string } | { t: "error"; code: string; message: string };

export const VIEW_ASK_MAX_BODY_BYTES =
  Math.ceil((VIEW_ASK_IMAGE_LIMITS.maxTotalBytes * 4) / 3) + (VIEW_ASK_LIMITS.maxPromptChars + VIEW_ASK_LIMITS.maxSystemChars) * 4 + 64 * 1024;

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

export const viewSendSource = (metadata: unknown): string | null => {
  const trigger = (metadata as { trigger?: { kind?: unknown; source?: unknown } } | null | undefined)?.trigger;
  if (trigger?.kind !== VIEW_SEND_TRIGGER) return null;
  // The title is the view author's own text (a shared View's is a stranger's): one plain line, quoted by whoever shows it.
  // eslint-disable-next-line no-control-regex
  const title = typeof trigger.source === "string" ? trigger.source.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/gu, " ").replace(/\s+/gu, " ").trim() : "";
  return title ? title.slice(0, 120) : "a view";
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
  perMinute: 120,
  perHour: 2_000,
  perViewPerMinute: 60,
} as const;

export type ViewFetchArgs = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  viewId?: string;
};

export type ViewFetchResult = { status: number; statusText: string; headers: Record<string, string>; url: string; body: string };

export type ViewCalls = {
  "views.ask": {
    args: { prompt: string; system?: string };
    result: { text: string; model: string };
  };
  "views.fetch": { args: ViewFetchArgs; result: ViewFetchResult };
  "views.reserveFetch": { args: { viewId?: string }; result: { ok: true } };
};
