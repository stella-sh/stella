// What a stella.sh download carries into Stella's first launch, and how a Windows download keeps it.
//
// A download names what it was for on its address (`from=<guide>`, `app=<id>`, `share=<slug>` with its link's `ref`,
// `ask=<request>`, the Messages `invite=<code>`); the browser records that address on the file and the launcher hands it to the app
// (install-source.ts, catalog-launch.ts). Windows drops that record (the file's Mark of the Web, its `Zone.Identifier`
// stream) the first time the downloaded launcher runs, so a Windows download is served under a name that carries it
// instead: `Stella-<token>.exe`, where the token is a hash of what it carries and stella.sh keeps the carry under it.
// At first run the app finds that name in Downloads and asks stella.sh for the carry (`/download/source/<token>`).
// Renaming doesn't touch the launcher's Authenticode signature, and the name stays short and plain (no user text).

import { catalogApp } from "./catalog-apps.js";
import { cleanAskText, cleanInviteCode, INSTALL_GUIDE_PATTERN } from "./install-source.js";
import { isSharedViewSlug, SHARED_VIEW_PARAM, SHARED_VIEW_REF_PATTERN } from "./view-share.js";

/**
 * The carry of a download's query, checked and in one order (`from`, `app`, `share`, `ref`, `ask`, `invite`), or null when it
 * carries nothing. The site's download route and its after-download panel both use it, so they name the same file.
 */
export const installCarryQuery = (query: URLSearchParams): string | null => {
  const carry = new URLSearchParams();
  const from = query.get("from")?.trim().toLowerCase();
  if (from && INSTALL_GUIDE_PATTERN.test(from)) carry.set("from", from);
  const app = catalogApp(query.get("app")?.trim().toLowerCase())?.id;
  if (app) carry.set("app", app);
  const share = query.get(SHARED_VIEW_PARAM)?.trim();
  if (isSharedViewSlug(share)) {
    carry.set(SHARED_VIEW_PARAM, share);
    const ref = query.get("ref")?.trim().toLowerCase();
    if (ref && SHARED_VIEW_REF_PATTERN.test(ref)) carry.set("ref", ref);
  }
  const ask = cleanAskText(query.get("ask"));
  if (ask) carry.set("ask", ask);
  const invite = cleanInviteCode(query.get("invite"));
  if (invite) carry.set("invite", invite);
  const text = carry.toString();
  return text ? text : null;
};

/** 12 base32 characters (60 bits) of the carry's SHA-256. */
export const DOWNLOAD_TOKEN_PATTERN = /^[a-z2-7]{12}$/;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export const downloadToken = async (carry: string): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(carry)));
  let out = "";
  for (let bit = 0; out.length < 12; bit += 5) {
    const pair = (digest[bit >> 3]! << 8) | digest[(bit >> 3) + 1]!;
    out += BASE32[(pair >> (11 - (bit & 7))) & 31];
  }
  return out;
};

export const windowsDownloadFileName = (token: string): string => `Stella-${token}.exe`;

/** A browser's numbered repeat of the same download (`… (1).exe`, Firefox's `…(1).exe`) still counts. */
const WINDOWS_DOWNLOAD_NAME = /^stella-([a-z2-7]{12}) ?(?:\(\d{1,3}\))?\.exe$/i;

export const downloadTokenFromFileName = (name: string): string | null =>
  WINDOWS_DOWNLOAD_NAME.exec(name.trim())?.[1]?.toLowerCase() ?? null;

/** `GET /download/source/<token>` answers `{ "url": "https://stella.sh/download/windows?<carry>" }`, or 404. */
export const DOWNLOAD_SOURCE_PATH = "/download/source/";

export const downloadSourceUrl = (token: string, origin = "https://stella.sh"): string =>
  `${origin.replace(/\/+$/, "")}${DOWNLOAD_SOURCE_PATH}${token}`;

/** The address a carry stands for: the one the browser would have recorded, which the app's readers take. */
export const installCarryAddress = (carry: string): string => `https://stella.sh/download/windows?${carry}`;

/** The carry address in a `/download/source/<token>` answer, checked against the token it was asked for. */
export const parseDownloadSource = async (token: string, body: unknown): Promise<string | null> => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const raw = (body as Record<string, unknown>).url;
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (url.origin !== "https://stella.sh" || url.pathname !== "/download/windows") return null;
    const carry = installCarryQuery(url.searchParams);
    return carry && (await downloadToken(carry)) === token ? installCarryAddress(carry) : null;
  } catch {
    return null;
  }
};