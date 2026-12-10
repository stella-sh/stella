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

/**
 * `reason` on an error event or a refusal: "own_ai" when the account runs on its own AI and has nothing connected
 * that can answer an App's ask from the cloud (so the app can offer to connect one).
 */
export type ViewAskEvent =
  | { t: "delta"; d: string }
  | { t: "done"; text: string; model: string }
  | { t: "error"; code: string; message: string; reason?: string };

export const VIEW_ASK_OWN_AI_REASON = "own_ai" as const;

/**
 * An App's ask in the cloud for an account without Stella's hosted models and nothing connected that can answer it
 * there (no API key and no ChatGPT plan). `views.ask` refuses FORBIDDEN with reason "own_ai"; the ask route answers
 * 402 `{ error: <message>, code: "usage_limit", reason: "free_allowance", cause: "own_ai" }`, the usage-limit shape.
 */
export const VIEW_ASK_OWN_AI_NEEDED_MESSAGE =
  "This App needs an AI to answer, and Stella runs on your own. Connect your ChatGPT plan or add an API key, and Apps can use it here too.";

/** The same account with an API key connected but no model picked for it yet. */
export const VIEW_ASK_PICK_MODEL_MESSAGE =
  "Pick a model for your API key in the model picker, and Apps can use it here too.";

export const VIEW_ASK_MAX_BODY_BYTES =
  Math.ceil((VIEW_ASK_IMAGE_LIMITS.maxTotalBytes * 4) / 3) + (VIEW_ASK_LIMITS.maxPromptChars + VIEW_ASK_LIMITS.maxSystemChars) * 4 + 64 * 1024;

export const VIEW_SEND_TRIGGER = "view";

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
