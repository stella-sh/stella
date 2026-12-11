import { emoteAccessOf, type EmoteAccess, type EmoteList } from "@stella/contracts/emotes";
import { currentEmoteList } from "./route.js";

const LIST_TTL_MS = 5 * 60_000;
// Values only, never a shared in-flight promise: another Durable Object can't await it once its owner has gone.
let cached: { at: number; list: EmoteList } | null = null;

export const cachedEmoteList = async (db: D1Database | undefined, now = Date.now()): Promise<EmoteList> => {
  if (cached && now - cached.at <= LIST_TTL_MS) return cached.list;
  const list = await currentEmoteList(db);
  cached = { at: now, list };
  return list;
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
