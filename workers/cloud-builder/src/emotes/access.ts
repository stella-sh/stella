import { emoteAccessOf, type EmoteAccess, type EmoteList } from "@stella/contracts/emotes";
import { currentEmoteList } from "./route.js";

const LIST_TTL_MS = 5 * 60_000;
let cached: { at: number; list: Promise<EmoteList> } | null = null;

export const cachedEmoteList = (db: D1Database | undefined, now = Date.now()): Promise<EmoteList> => {
  if (!cached || now - cached.at > LIST_TTL_MS) {
    const list = currentEmoteList(db);
    cached = { at: now, list };
    list.catch(() => {
      if (cached?.list === list) cached = null;
    });
  }
  return cached.list;
};

export const emoteAccessForOwner = async (
  db: D1Database | undefined,
  emotesEnabled: () => Promise<unknown>,
): Promise<EmoteAccess | null> => {
  try {
    if ((await emotesEnabled()) !== true) return null;
    return emoteAccessOf(await cachedEmoteList(db));
  } catch {
    return null;
  }
};
