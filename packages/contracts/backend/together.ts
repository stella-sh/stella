import type { ViewStorageChange, ViewStorageWritten } from "./view-storage.js";

export const TOGETHER_LIMITS = {
  people: 50,
  socketsPerAddress: 25,
  messageBytes: 300 * 1024,
  nameLength: 24,
  personWrites: { burst: 40, perSecond: 8 },
  roomWrites: { burst: 100, perSecond: 20 },
  roomBytes: { burst: 1024 * 1024, perSecond: 128 * 1024 },
  writesPerDay: 50_000,
} as const;

export const TOGETHER_LINK_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export type TogetherLink = { slug: string; url: string; title: string | null; createdAt: number; expiresAt: number };

/** Why this App can't be used together: it reaches the owner's Stella, computer or files. */
export type TogetherRefusal = "private_access" | "helper" | "not_app";

export type TogetherStatus = { link: TogetherLink | null; refusal: TogetherRefusal | null };

export type TogetherCalls = {
  "together.start": { args: { viewId: string }; result: TogetherLink };
  "together.stop": { args: { slug: string }; result: { stopped: true } };
  /** A socket address, good for one minute, that joins as the App's owner to show who is here. */
  "together.host": { args: { slug: string }; result: { socket: string } };
};

export type TogetherViews = {
  "together.status": { args: { viewId: string }; result: TogetherStatus };
};

export type TogetherPerson = {
  id: string;
  name: string | null;
  /** Tells unnamed guests apart: "Guest 2". */
  n: number;
  host: boolean;
};

export type TogetherClientMessage =
  | { t: "write"; id: number; clear?: boolean; changes: ViewStorageChange[] }
  | { t: "name"; name: string };

export type TogetherServerMessage =
  | { t: "state"; seq: number; values: Record<string, unknown>; you: string; people: TogetherPerson[] }
  | { t: "changes"; seq: number; changes: { key: string; value: unknown }[] }
  | ({ t: "wrote"; id: number } & Pick<ViewStorageWritten, "seq" | "conflicts">)
  | { t: "refused"; id: number; message: string; retry: boolean }
  | { t: "people"; people: TogetherPerson[] }
  | { t: "reload" };

export const TOGETHER_CLOSE = { ended: 4410, full: 4429, abuse: 4400 } as const;

export const TOGETHER_PING = "ping";
export const TOGETHER_PONG = "pong";

export const togetherSocketPath = (slug: string): string => `/api/together/${slug}/socket`;

export const togetherName = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const name = raw
    .normalize("NFC")
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return name ? [...name].slice(0, TOGETHER_LIMITS.nameLength).join("").trim() : null;
};

const PRIVATE_CALLS = ["ask", "send", "helper", "keepFile", "removeFile", "pickFolder", "folders", "transcribe", "record", "location"] as const;
const PRIVATE_NAMES = PRIVATE_CALLS.join("|");
const PRIVATE_USE = [
  /\bclipboard\s*(?:\?\.|\.)\s*readText\b/u,
  new RegExp(`\\b(?:stella|view)\\s*(?:\\?\\.|\\.)\\s*(?:${PRIVATE_NAMES})\\b`, "u"),
  new RegExp(`\\b(?:stella|view)\\s*(?:\\?\\.)?\\[\\s*["'\`](?:${PRIVATE_NAMES})["'\`]`, "u"),
  new RegExp(`\\{[^{}]*\\b(?:${PRIVATE_NAMES})\\b[^{}]*\\}\\s*=\\s*(?:window\\s*\\.\\s*)?(?:stella|view|require\\s*\\()`, "u"),
  new RegExp(`\\bimport\\s*\\{[^{}]*\\b(?:${PRIVATE_NAMES})\\b[^{}]*\\}\\s*from`, "u"),
];

/** App code is the owner's own; this finds an honest use of what guests must never set off, not a hidden one. */
export const usesPrivateAccess = (source: string): boolean => {
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/^[ \t]*\/\/.*$/gmu, "");
  return PRIVATE_USE.some((use) => use.test(code));
};