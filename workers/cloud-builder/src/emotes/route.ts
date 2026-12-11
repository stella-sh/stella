import {
  isEmoteId,
  isEmoteName,
  isEmoteProvider,
  type Emote,
  type EmoteList,
} from "@stella/contracts/emotes";
import { DEFAULT_EMOTES } from "./catalog.js";

type OverrideRow = {
  provider: string;
  emote_id: string;
  name: string;
  status: string;
  animated: number;
  width: number;
  height: number;
};

const key = (e: { provider: string; id: string }) => `${e.provider}:${e.id}`;

const readOverrides = async (db: D1Database | undefined): Promise<OverrideRow[]> => {
  if (!db) return [];
  try {
    const rows = await db
      .prepare("SELECT provider, emote_id, name, status, animated, width, height FROM emote_overrides ORDER BY updated_at")
      .all<OverrideRow>();
    return rows.results ?? [];
  } catch {
    return [];
  }
};

/** The bundled defaults with D1's changes: a blocked emote leaves the list (its name is listed as blocked), an approved one joins it unless its name is taken. */
export const currentEmoteList = async (db: D1Database | undefined): Promise<EmoteList> => {
  const overrides = await readOverrides(db);
  const blockedKeys = new Set<string>();
  const blockedNames = new Set<string>();
  const added: Emote[] = [];
  for (const row of overrides) {
    if (!isEmoteProvider(row.provider) || !isEmoteId(row.emote_id) || !isEmoteName(row.name)) continue;
    if (row.status === "blocked") {
      blockedKeys.add(`${row.provider}:${row.emote_id}`);
      blockedNames.add(row.name);
    } else if (row.status === "approved") {
      added.push({ name: row.name, provider: row.provider, id: row.emote_id, animated: row.animated === 1, w: row.width, h: row.height });
    }
  }
  const emotes: Emote[] = [];
  const names = new Set<string>();
  for (const emote of [...DEFAULT_EMOTES, ...added]) {
    if (names.has(emote.name)) continue;
    names.add(emote.name);
    if (blockedKeys.has(key(emote))) blockedNames.add(emote.name);
    else emotes.push(emote);
  }
  const body = { emotes, blocked: [...blockedNames].filter((name) => !emotes.some((e) => e.name === name)).sort() };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(body)));
  const revision = [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { revision, ...body };
};

export const emotesResponse = async (request: Request, db: D1Database | undefined): Promise<Response> => {
  const list = await currentEmoteList(db);
  const etag = `"${list.revision}"`;
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=300, stale-while-revalidate=600",
    "Content-Type": "application/json; charset=utf-8",
    ETag: etag,
  };
  if (request.headers.get("if-none-match")?.replace(/^W\//u, "") === etag) return new Response(null, { status: 304, headers });
  return new Response(JSON.stringify(list), { status: 200, headers });
};

/** Admin: approve or block one emote. A name already approved for another emote can't be reused. */
export const setEmoteOverride = async (
  db: D1Database,
  body: Record<string, unknown>,
  now: number,
): Promise<{ ok: true; list: EmoteList } | { ok: false; error: string }> => {
  const { provider, id, status } = body;
  if (!isEmoteProvider(provider) || typeof id !== "string" || !isEmoteId(id)) return { ok: false, error: "provider (7tv|bttv) and id are required." };
  if (status !== "approved" && status !== "blocked" && status !== "default") return { ok: false, error: "status is approved, blocked or default." };
  if (status === "default") {
    await db.prepare("DELETE FROM emote_overrides WHERE provider = ? AND emote_id = ?").bind(provider, id).run();
    return { ok: true, list: await currentEmoteList(db) };
  }
  const known = DEFAULT_EMOTES.find((e) => e.provider === provider && e.id === id);
  const name = typeof body.name === "string" ? body.name : known?.name;
  if (!name || !isEmoteName(name)) return { ok: false, error: "name is required for an emote outside the defaults." };
  if (status === "approved") {
    const list = await currentEmoteList(db);
    const taken = list.emotes.find((e) => e.name === name);
    if (taken && (taken.provider !== provider || taken.id !== id)) return { ok: false, error: `${name} already means ${taken.provider} ${taken.id}.` };
  }
  const dim = (v: unknown, d: number) => (typeof v === "number" && v > 0 && v <= 512 ? Math.round(v) : d);
  await db
    .prepare(
      `INSERT INTO emote_overrides (provider, emote_id, name, status, animated, width, height, note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, emote_id) DO UPDATE SET name = excluded.name, status = excluded.status, animated = excluded.animated,
         width = excluded.width, height = excluded.height, note = excluded.note, updated_at = excluded.updated_at`,
    )
    .bind(
      provider,
      id,
      name,
      status,
      (body.animated ?? known?.animated) === true ? 1 : 0,
      dim(body.w, known?.w ?? 32),
      dim(body.h, known?.h ?? 32),
      typeof body.note === "string" ? body.note.slice(0, 500) : null,
      now,
    )
    .run();
  return { ok: true, list: await currentEmoteList(db) };
};
