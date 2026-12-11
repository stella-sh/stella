import { useSyncExternalStore } from "react";
import {
  EMOTES_PATH,
  EMPTY_EMOTE_LOOKUP,
  emoteImageUrl,
  emoteLookup,
  readEmoteList,
  type Emote,
  type EmoteList,
  type EmoteLookup,
} from "@stella/contracts/emotes";
import { backendUrl } from "@/platform/backend/backend-url";

const REFRESH_MS = 60 * 60_000;

let list: EmoteList | null = null;
let enabled = false;
let lookup: EmoteLookup = EMPTY_EMOTE_LOOKUP;
let sources: Record<string, string> | undefined;
let fetchedAt = 0;
let inflight: Promise<void> | null = null;
let etag: string | null = null;
const listeners = new Set<() => void>();

const publish = () => {
  lookup = emoteLookup(list, enabled);
  sources = lookup.shown.size
    ? Object.fromEntries([...lookup.shown.values()].map((emote) => [emote.name, emoteImageUrl(emote)]))
    : undefined;
  for (const listener of listeners) listener();
};

/** Fetches the approved list from Stella's backend: once a session, again hourly or when Emotes is turned on. */
export const refreshEmoteList = (force = false): Promise<void> => {
  if (!backendUrl) return Promise.resolve();
  if (inflight) return inflight;
  if (!force && list && Date.now() - fetchedAt < REFRESH_MS) return Promise.resolve();
  inflight = fetch(`${backendUrl}${EMOTES_PATH}`, { headers: etag ? { "if-none-match": etag } : {} })
    .then(async (response) => {
      fetchedAt = Date.now();
      if (response.status === 304) return;
      if (!response.ok) return;
      const next = readEmoteList(await response.json());
      if (!next || next.revision === list?.revision) return;
      etag = response.headers.get("etag");
      list = next;
      publish();
    })
    .catch(() => {})
    .finally(() => {
      inflight = null;
    });
  return inflight;
};

/** The account's Emotes setting, as the bridge reads it (off when signed out). */
export const setEmotesEnabled = (value: boolean): void => {
  if (value === enabled) return;
  enabled = value;
  publish();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  void refreshEmoteList();
  return () => listeners.delete(listener);
};

/** How `:name:` shortcodes show: drawn when Emotes is on, as a bare name when the list knows it, else as written. */
export const useEmoteLookup = (): EmoteLookup => useSyncExternalStore(subscribe, () => lookup);

/** Image URLs for the emotes drawn right now (name → provider CDN), or undefined while none are. */
export const useEmoteSources = (): Record<string, string> | undefined => useSyncExternalStore(subscribe, () => sources);

export const emoteNamed = (name: string): Emote | undefined => lookup.shown.get(name);
