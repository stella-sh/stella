import {
  emoteNamesIn,
  foldEmoteName,
  freeEmoteName,
  SOCIAL_EMOTE_LIMITS,
  SOCIAL_EMOTE_NAME_PATTERN,
  suggestEmoteName,
  type SocialEmote,
  type SocialEmoteCalls,
  type SocialTeamEmote,
} from "@stella/contracts/backend/social-emotes";
import { isStandardEmojiName } from "@stella/contracts/backend/social-emote-reserved";
import { inertText } from "@stella/contracts/inert-text";
import type { SocialPerson } from "@stella/contracts/backend/social";
import { buildCapabilityDenial, hasCapability, toCapabilityAudience } from "@stella/contracts/capabilities";
import { nanoBanana3CostMicroCents, NANO_BANANA_3, TARIFF_VERSION, type CostOutcome } from "@stella/contracts/billing-tariffs";
import { empty, object, string } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDbReader, OwnerDomain } from "../registry.js";
import { billingAccess, billingSubscriber, reserveSpend, settleSpend } from "./billing.js";
import { costEnding } from "../../billing/cost-ending.js";
import { deletePictures, pictureIdOfUrl, PICTURE_ID_PATTERN, storePicture } from "../../social/pictures.js";
import { decodePng, encodePng, fitEmote } from "../../social/emote-image.js";
import { randomBase32 } from "../../social/protocol.js";
import { d1, hubStub, personView, pictureUrl, readMe, requireMe, requireWriter, socialEmoteHooks } from "./social-core.js";

type Args<K extends keyof SocialEmoteCalls> = SocialEmoteCalls[K]["args"];
type Result<K extends keyof SocialEmoteCalls> = SocialEmoteCalls[K]["result"];

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const DRAFT_TTL_MS = DAY;
const DRAFTS_JOB = "social.emoteDrafts";
const MAKE_TIMEOUT_MS = 45_000;
const RESERVE_USD = 0.06;
const MAKE_LIMITS = [
  { scope: "social.emoteMake", count: 20, windowMs: HOUR, message: "You've made a lot of emotes this hour. Try again in a while." },
  { scope: "social.emoteMakeDay", count: 60, windowMs: DAY, message: "That's a lot of emotes for one day. Try again tomorrow." },
] as const;
const COPY_LIMIT = { count: 200, windowMs: HOUR };

/** What the image model is told about every emote; the person's own words follow as the request. */
const EMOTE_STYLE =
  "You draw chat emotes: small square stickers like Discord or Twitch custom emotes. Draw exactly one subject from the request, centered and filling the frame almost edge to edge, never cut off. Prefer a close-up of the face or upper body with at most one prop. Bold, simple shapes; a thick dark outline around the whole subject; flat, saturated, high-contrast colours; a big, readable face or gesture; almost no fine detail, texture or small floating extras. No background, no ground shadow, no frame, no border, no text unless the request asks for words. It must still read clearly at 28 pixels wide.";

export const SOCIAL_EMOTES_MIGRATION = {
  id: "social-emotes.1",
  statements: [
    `CREATE TABLE social_emotes (
       emote_id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, picture_id TEXT NOT NULL, url TEXT NOT NULL,
       prompt TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
    `CREATE TABLE social_emote_drafts (
       draft_id TEXT PRIMARY KEY, picture_id TEXT NOT NULL, url TEXT NOT NULL, prompt TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  ],
};

type EmoteRow = { emote_id: string; name: string; picture_id: string; url: string; prompt: string; created_at: number };
type DraftRow = { draft_id: string; picture_id: string; url: string; prompt: string; created_at: number };
type TeamEmoteRow = { name: string; picture_id: string; url: string; added_by_person: string; added_at: number };

const emoteView = (row: EmoteRow): SocialEmote => ({ id: row.emote_id, name: row.name, url: row.url, createdAt: row.created_at });

const readEmotes = (db: OwnerDbReader): SocialEmote[] =>
  db.all<EmoteRow>("SELECT * FROM social_emotes ORDER BY created_at DESC").map(emoteView);

const oneLine = (value: string): string =>
  value.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim();

const checkName = (raw: string): string => {
  const name = foldEmoteName(raw.replace(/^:+|:+$/gu, ""));
  if (!SOCIAL_EMOTE_NAME_PATTERN.test(name)) {
    throw new RpcError("BAD_REQUEST", `An emote name is ${SOCIAL_EMOTE_LIMITS.nameMinChars}–${SOCIAL_EMOTE_LIMITS.nameMaxChars} letters, digits or _.`, { reason: "emote_name" });
  }
  if (isStandardEmojiName(name)) throw new RpcError("CONFLICT", `:${name}: is a standard emoji. Pick another name.`, { reason: "emote_name_standard" });
  return name;
};

const mineTaken = (db: OwnerDbReader, exceptId?: string) => (name: string): boolean =>
  isStandardEmojiName(name) || Boolean(db.one("SELECT 1 AS x FROM social_emotes WHERE name = ? AND emote_id <> ?", name, exceptId ?? ""));

const ensureRoom = (db: OwnerDbReader): void => {
  const count = db.one<{ n: number }>("SELECT COUNT(*) AS n FROM social_emotes")?.n ?? 0;
  if (count >= SOCIAL_EMOTE_LIMITS.perPerson) {
    throw new RpcError("CONFLICT", `You can keep ${SOCIAL_EMOTE_LIMITS.perPerson} emotes. Delete one to keep another.`, { reason: "emote_limit" });
  }
};

const base64 = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
};

const toWebp = async (env: Cloudflare.Env, png: Uint8Array): Promise<{ bytes: Uint8Array; type: string }> => {
  if (!env.IMAGES) return { bytes: png, type: "image/png" };
  try {
    const result = await env.IMAGES.input(new Response(png).body as ReadableStream<Uint8Array>).output({ format: "image/webp", quality: 90 });
    const bytes = new Uint8Array(await result.response().arrayBuffer());
    return bytes.length > 0 && bytes.length < png.length ? { bytes, type: "image/webp" } : { bytes: png, type: "image/png" };
  } catch {
    return { bytes: png, type: "image/png" };
  }
};

type Generated = { png: Uint8Array; usage: { input: number; text: number; image: number } };

class EmoteRefused extends Error {}

const geminiKey = (env: Cloudflare.Env): string | null => {
  const value = (env as unknown as Record<string, unknown>).GOOGLE_AI_API_KEY;
  return typeof value === "string" && value.trim() ? value.trim() : null;
};

/** One image from Nano Banana 3 with a transparent background. */
const generate = async (apiKey: string, prompt: string): Promise<Generated> => {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${NANO_BANANA_3.model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
    signal: AbortSignal.timeout(MAKE_TIMEOUT_MS),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: EMOTE_STYLE }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig: { imageSize: "512x512", background: "TRANSPARENT" },
        thinkingConfig: { thinkingLevel: "MINIMAL" },
      },
    }),
  });
  const body = (await response.json().catch(() => null)) as {
    candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ inlineData?: { data?: string } }> } }>;
    promptFeedback?: { blockReason?: string };
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; candidatesTokensDetails?: Array<{ modality?: string; tokenCount?: number }> };
    error?: { message?: string; status?: string };
  } | null;
  if (!response.ok) {
    const message = body?.error?.message ?? `status ${response.status}`;
    if (response.status === 400 && /safety|block|prohibit/iu.test(message)) throw new EmoteRefused(message);
    throw new Error(`Nano Banana 3: ${message}`);
  }
  const usage = body?.usageMetadata ?? {};
  const image = usage.candidatesTokensDetails?.find((d) => d.modality === "IMAGE")?.tokenCount ?? 0;
  const counted = { input: usage.promptTokenCount ?? 0, image, text: Math.max(0, (usage.candidatesTokenCount ?? 0) - image) + (usage.thoughtsTokenCount ?? 0) };
  const data = body?.candidates?.[0]?.content?.parts?.find((part) => part.inlineData?.data)?.inlineData?.data;
  if (!data) {
    const reason = body?.promptFeedback?.blockReason ?? body?.candidates?.[0]?.finishReason ?? "no image";
    throw Object.assign(new EmoteRefused(reason), { usage: counted });
  }
  return { png: Uint8Array.from(atob(data), (c) => c.charCodeAt(0)), usage: counted };
};

const settle = (ctx: OwnerContext, draftId: string, outcome: CostOutcome, charge: number, providerCost: number, usage: Generated["usage"] | null, reason: string) => {
  settleSpend(ctx, {
    receiptId: `emote:${draftId}`,
    reservationId: `emote:${draftId}`,
    release: true,
    chargeMicroCents: charge,
    creditOnly: true,
    cost: {
      id: `emote:${draftId}`,
      category: "media",
      provider: "google",
      sku: NANO_BANANA_3.model,
      quantity: { images: outcome === "succeeded" ? 1 : 0, inputTokens: usage?.input ?? 0, textTokens: usage?.text ?? 0, imageTokens: usage?.image ?? 0 },
      providerCostMicroCents: providerCost,
      basis: usage ? "actual" : "estimated",
      outcome,
      ...costEnding({ endedBy: outcome === "succeeded" ? "provider" : reason === "moderation_refused" ? "provider" : "stella", reason }),
      attempt: 1,
      requestId: draftId,
      tariffVersion: TARIFF_VERSION,
    },
  });
};

const makeEmote = async (ctx: OwnerContext, args: Args<"social.makeEmote">): Promise<Result<"social.makeEmote">> => {
  requireWriter(ctx);
  const prompt = oneLine(args.prompt).slice(0, SOCIAL_EMOTE_LIMITS.promptMaxChars);
  if (!prompt) throw new RpcError("BAD_REQUEST", "Say what the emote should be.");
  if (!billingSubscriber(ctx)) throw new RpcError("FORBIDDEN", "Making emotes comes with a Stella plan.", { reason: "emotes_subscription_required" });
  const access = billingAccess(ctx);
  const audience = toCapabilityAudience(access.audience) ?? "free";
  if (!hasCapability(audience, "image_generation")) {
    throw new RpcError("FORBIDDEN", buildCapabilityDenial("image_generation", audience).message, { reason: "capability_required" });
  }
  const apiKey = geminiKey(ctx.env);
  if (!apiKey) throw new RpcError("UNAVAILABLE", "Making emotes isn't available right now.");
  for (const spec of MAKE_LIMITS) enforceOwnerRateLimit(ctx.db, ctx.now, spec.scope, spec, spec.message);
  const draftId = randomBase32(20);
  const hold = reserveSpend(ctx, { id: `emote:${draftId}`, microCents: Math.round(RESERVE_USD * 100_000_000), expiresAt: ctx.now + 10 * 60_000, category: "media", creditOnly: true });
  if (!hold.reserved) {
    throw new RpcError("RATE_LIMITED", "Add credit to make another emote.", {
      retryAfterMs: hold.retryAfterMs,
      reason: "usage_limit",
    });
  }
  const started = Date.now();
  let generated: Generated;
  try {
    generated = await generate(apiKey, prompt);
  } catch (error) {
    const usage = (error as { usage?: Generated["usage"] }).usage ?? null;
    const refused = error instanceof EmoteRefused;
    settle(ctx, draftId, "failed", 0, usage ? nanoBanana3CostMicroCents(usage) : 0, usage, refused ? "moderation_refused" : "provider_error");
    console.log(JSON.stringify({ event: "social_emote_failed", refused, ms: Date.now() - started, message: error instanceof Error ? error.message.slice(0, 200) : String(error) }));
    if (refused) throw new RpcError("BAD_REQUEST", "That one can't be made. Try describing something else.", { reason: "emote_refused" });
    throw new RpcError("UNAVAILABLE", "The emote couldn't be made just now. Try again.");
  }
  const cost = nanoBanana3CostMicroCents(generated.usage);
  const modelMs = Date.now() - started;
  let stored: { pictureId: string; preview: string };
  try {
    const decoded = await decodePng(generated.png);
    const fitted = decoded ? await encodePng(fitEmote(decoded, SOCIAL_EMOTE_LIMITS.pictureEdge)) : generated.png;
    const out = await toWebp(ctx.env, fitted);
    const picture = await storePicture(ctx.env, out.bytes);
    stored = { pictureId: picture.pictureId, preview: `data:${out.type};base64,${base64(out.bytes)}` };
  } catch (error) {
    settle(ctx, draftId, "failed", 0, cost, generated.usage, "output_store_failed");
    console.error(JSON.stringify({ event: "social_emote_store_failed", message: error instanceof Error ? error.message : String(error) }));
    throw new RpcError("UNAVAILABLE", "The emote couldn't be saved just now. Try again.");
  }
  try {
    settle(ctx, draftId, "succeeded", cost, cost, generated.usage, "completed");
  } catch (error) {
    await deletePictures(ctx.env, [stored.pictureId]);
    throw error;
  }
  const url = pictureUrl(ctx.env, stored.pictureId);
  ctx.db.run("INSERT INTO social_emote_drafts (draft_id, picture_id, url, prompt, created_at) VALUES (?, ?, ?, ?, ?)", draftId, stored.pictureId, url, prompt, ctx.now);
  ctx.jobs.schedule(DRAFTS_JOB, ctx.now + DRAFT_TTL_MS + 60_000, {}, { id: DRAFTS_JOB });
  console.log(JSON.stringify({ event: "social_emote_made", modelMs, totalMs: Date.now() - started, chargedMicroCents: cost }));
  return { draftId, url, preview: stored.preview, name: freeEmoteName(suggestEmoteName(prompt), mineTaken(ctx.db)) };
};

const registerPicture = async (ctx: OwnerContext, pictureId: string, prompt: string): Promise<void> => {
  const me = requireMe(ctx);
  await d1(ctx.env)
    .prepare("INSERT OR IGNORE INTO social_emote_pictures (picture_id, owner_id, person_id, prompt, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(pictureId, ctx.ownerId, me.person_id, prompt, ctx.now)
    .run();
};

const insertEmote = (ctx: OwnerContext, name: string, pictureId: string, url: string, prompt: string): SocialEmote => {
  const row: EmoteRow = { emote_id: randomBase32(16), name, picture_id: pictureId, url, prompt, created_at: ctx.now };
  ctx.db.run(
    "INSERT INTO social_emotes (emote_id, name, picture_id, url, prompt, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    row.emote_id,
    row.name,
    row.picture_id,
    row.url,
    row.prompt,
    row.created_at,
  );
  return emoteView(row);
};

const keepEmote = async (ctx: OwnerContext, args: Args<"social.keepEmote">): Promise<Result<"social.keepEmote">> => {
  requireWriter(ctx);
  const draft = ctx.db.one<DraftRow>("SELECT * FROM social_emote_drafts WHERE draft_id = ?", args.draftId);
  if (!draft) {
    const kept = ctx.db.one<EmoteRow>("SELECT * FROM social_emotes WHERE name = ?", foldEmoteName(args.name));
    if (kept) return emoteView(kept);
    throw new RpcError("NOT_FOUND", "That emote is gone. Make it again.");
  }
  const name = checkName(args.name);
  if (mineTaken(ctx.db)(name)) throw new RpcError("CONFLICT", `You already have :${name}:. Pick another name.`, { reason: "emote_name_taken" });
  ensureRoom(ctx.db);
  await registerPicture(ctx, draft.picture_id, draft.prompt);
  const emote = insertEmote(ctx, name, draft.picture_id, draft.url, draft.prompt);
  ctx.db.run("DELETE FROM social_emote_drafts WHERE draft_id = ?", draft.draft_id);
  return emote;
};

type PictureEntry = { picture_id: string; removed_at: number | null };

const livePicture = async (env: Cloudflare.Env, url: string): Promise<string> => {
  const pictureId = pictureIdOfUrl(url);
  const entry = pictureId
    ? await d1(env).prepare("SELECT picture_id, removed_at FROM social_emote_pictures WHERE picture_id = ?").bind(pictureId).first<PictureEntry>()
    : null;
  if (!entry || entry.removed_at !== null) throw new RpcError("NOT_FOUND", "That emote isn't available anymore.");
  return entry.picture_id;
};

const addEmote = async (ctx: OwnerContext, args: Args<"social.addEmote">): Promise<Result<"social.addEmote">> => {
  requireWriter(ctx);
  enforceOwnerRateLimit(ctx.db, ctx.now, "social.emoteCopy", COPY_LIMIT, "That's a lot of emotes at once. Wait a moment.");
  const pictureId = await livePicture(ctx.env, args.url);
  const held = ctx.db.one<EmoteRow>("SELECT * FROM social_emotes WHERE picture_id = ?", pictureId);
  if (held) return emoteView(held);
  ensureRoom(ctx.db);
  const name = freeEmoteName(checkName(args.name), mineTaken(ctx.db));
  return insertEmote(ctx, name, pictureId, pictureUrl(ctx.env, pictureId), "");
};

const renameEmote = (ctx: OwnerContext, args: Args<"social.renameEmote">): Result<"social.renameEmote"> => {
  requireWriter(ctx);
  const row = ctx.db.one<EmoteRow>("SELECT * FROM social_emotes WHERE emote_id = ?", args.emoteId);
  if (!row) throw new RpcError("NOT_FOUND", "That emote is gone.");
  const name = checkName(args.name);
  if (name !== row.name && mineTaken(ctx.db, row.emote_id)(name)) throw new RpcError("CONFLICT", `You already have :${name}:. Pick another name.`, { reason: "emote_name_taken" });
  ctx.db.run("UPDATE social_emotes SET name = ? WHERE emote_id = ?", name, row.emote_id);
  return emoteView({ ...row, name });
};

const deleteEmote = (ctx: OwnerContext, args: Args<"social.deleteEmote">): Result<"social.deleteEmote"> => {
  requireWriter(ctx);
  if (!ctx.db.one<{ emote_id: string }>("SELECT emote_id FROM social_emotes WHERE emote_id = ?", args.emoteId)) throw new RpcError("NOT_FOUND", "That emote is gone.");
  ctx.db.run("DELETE FROM social_emotes WHERE emote_id = ?", args.emoteId);
  return { ok: true };
};

const teamRole = (db: OwnerDbReader, communityId: string): string => {
  const row = db.one<{ role: string }>("SELECT role FROM social_communities WHERE community_id = ?", communityId);
  if (!row) throw new RpcError("FORBIDDEN", "You aren't on this team.");
  return row.role;
};

const people = async (ctx: OwnerContext, ids: string[]): Promise<Map<string, SocialPerson>> => {
  const out = new Map<string, SocialPerson>();
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const known = personView(ctx.db, id, ctx.now);
    if (known) out.set(id, known);
    else missing.push(id);
  }
  if (missing.length) {
    const rows = await d1(ctx.env)
      .prepare("SELECT person_id, handle, name FROM social_profiles WHERE person_id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(missing))
      .all<{ person_id: string; handle: string; name: string }>();
    for (const row of rows.results ?? []) out.set(row.person_id, { id: row.person_id, handle: row.handle, name: row.name, avatarUrl: null });
  }
  return out;
};

const teamEmotes = async (ctx: OwnerContext, args: Args<"social.teamEmotes">): Promise<Result<"social.teamEmotes">> => {
  requireMe(ctx);
  const role = teamRole(ctx.db, args.communityId);
  const db = d1(ctx.env);
  const [emotes, removed] = await db.batch([
    db.prepare("SELECT name, picture_id, url, added_by_person, added_at FROM social_team_emotes WHERE community_id = ? ORDER BY added_at DESC").bind(args.communityId),
    db.prepare("SELECT picture_id FROM social_team_emote_removed WHERE community_id = ?").bind(args.communityId),
  ]);
  const rows = (emotes?.results ?? []) as TeamEmoteRow[];
  const who = await people(ctx, rows.map((row) => row.added_by_person));
  return {
    emotes: rows.map((row): SocialTeamEmote => ({ name: row.name, url: row.url, addedBy: who.get(row.added_by_person) ?? null, addedAt: row.added_at })),
    removed: ((removed?.results ?? []) as Array<{ picture_id: string }>).map((row) => pictureUrl(ctx.env, row.picture_id)),
    canRemove: role === "owner" || role === "admin",
  };
};

const addTeamEmote = async (ctx: OwnerContext, args: Args<"social.addTeamEmote">): Promise<Result<"social.addTeamEmote">> => {
  const me = requireWriter(ctx);
  teamRole(ctx.db, args.communityId);
  const row = ctx.db.one<EmoteRow>("SELECT * FROM social_emotes WHERE emote_id = ?", args.emoteId);
  if (!row) throw new RpcError("NOT_FOUND", "That emote is gone.");
  if (!(await hubStub(ctx.env, args.communityId).hasMember({ personId: me.person_id }))) throw new RpcError("FORBIDDEN", "You aren't on this team.");
  await livePicture(ctx.env, row.url);
  const db = d1(ctx.env);
  const [count, removed, same] = await db.batch([
    db.prepare("SELECT COUNT(*) AS n FROM social_team_emotes WHERE community_id = ?").bind(args.communityId),
    db.prepare("SELECT 1 AS x FROM social_team_emote_removed WHERE community_id = ? AND picture_id = ?").bind(args.communityId, row.picture_id),
    db.prepare("SELECT name FROM social_team_emotes WHERE community_id = ? AND picture_id = ?").bind(args.communityId, row.picture_id),
  ]);
  if (removed?.results?.length) throw new RpcError("FORBIDDEN", "The team's admins removed this emote.", { reason: "emote_removed" });
  const existing = (same?.results?.[0] as { name?: string } | undefined)?.name;
  if (existing) return { name: existing, url: row.url, addedBy: personView(ctx.db, me.person_id, ctx.now), addedAt: ctx.now };
  if (((count?.results?.[0] as { n?: number } | undefined)?.n ?? 0) >= SOCIAL_EMOTE_LIMITS.perTeam) {
    throw new RpcError("CONFLICT", `A team can have ${SOCIAL_EMOTE_LIMITS.perTeam} emotes. An admin can remove some first.`, { reason: "emote_team_limit" });
  }
  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO social_team_emotes (community_id, name, picture_id, url, added_by_person, added_by_owner, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(args.communityId, row.name, row.picture_id, row.url, me.person_id, ctx.ownerId, ctx.now)
    .run();
  if (!inserted.meta.changes) throw new RpcError("CONFLICT", `This team already has :${row.name}:. Rename yours first.`, { reason: "emote_name_taken" });
  return { name: row.name, url: row.url, addedBy: { id: me.person_id, handle: me.handle, name: me.name, avatarUrl: me.picture_url ?? null }, addedAt: ctx.now };
};

const removeTeamEmote = async (ctx: OwnerContext, args: Args<"social.removeTeamEmote">): Promise<Result<"social.removeTeamEmote">> => {
  const me = requireWriter(ctx);
  const role = teamRole(ctx.db, args.communityId);
  const admin = role === "owner" || role === "admin";
  const db = d1(ctx.env);
  const row = await db
    .prepare("SELECT picture_id, added_by_person FROM social_team_emotes WHERE community_id = ? AND name = ?")
    .bind(args.communityId, args.name)
    .first<{ picture_id: string; added_by_person: string }>();
  if (!row) return { ok: true };
  const own = row.added_by_person === me.person_id;
  if (!admin && !own) throw new RpcError("FORBIDDEN", "Only the team's owner and admins can remove emotes others added.");
  const statements = [db.prepare("DELETE FROM social_team_emotes WHERE community_id = ? AND name = ?").bind(args.communityId, args.name)];
  if (admin && !own) {
    statements.push(
      db
        .prepare("INSERT OR IGNORE INTO social_team_emote_removed (community_id, picture_id, removed_by, removed_at) VALUES (?, ?, ?, ?)")
        .bind(args.communityId, row.picture_id, me.person_id, ctx.now),
    );
  }
  await db.batch(statements);
  return { ok: true };
};

/** `:name:` in a message resolved to pictures: the sender's own emotes, then (in a Team's channel) the Team's. */
const resolveEmotes = async (ctx: OwnerContext, input: { text: string; communityId: string | null }): Promise<Record<string, string>> => {
  const names = emoteNamesIn(input.text);
  if (names.length === 0) return {};
  const out: Record<string, string> = {};
  for (const row of ctx.db.all<{ name: string; url: string }>("SELECT name, url FROM social_emotes WHERE name IN (SELECT value FROM json_each(?))", JSON.stringify(names))) out[row.name] = row.url;
  const rest = names.filter((name) => !out[name]);
  if (rest.length && input.communityId && ctx.env.DB) {
    const found = await ctx.env.DB.prepare(
      `SELECT e.name, e.url FROM social_team_emotes e
       WHERE e.community_id = ? AND e.name IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM social_team_emote_removed r WHERE r.community_id = e.community_id AND r.picture_id = e.picture_id)`,
    )
      .bind(input.communityId, JSON.stringify(rest))
      .all<{ name: string; url: string }>()
      .catch(() => null);
    for (const row of found?.results ?? []) out[row.name] = row.url;
  }
  return out;
};

socialEmoteHooks.resolve = resolveEmotes;

const expireDrafts = async (ctx: OwnerContext): Promise<void> => {
  const cutoff = ctx.now - DRAFT_TTL_MS;
  const old = ctx.db.all<DraftRow>("SELECT * FROM social_emote_drafts WHERE created_at <= ?", cutoff);
  const kept = new Set(ctx.db.all<{ picture_id: string }>("SELECT picture_id FROM social_emotes").map((row) => row.picture_id));
  await deletePictures(ctx.env, old.map((row) => row.picture_id).filter((id) => !kept.has(id)));
  ctx.db.run("DELETE FROM social_emote_drafts WHERE created_at <= ?", cutoff);
  const next = ctx.db.one<{ at: number | null }>("SELECT MIN(created_at) AS at FROM social_emote_drafts")?.at;
  if (next) ctx.jobs.schedule(DRAFTS_JOB, next + DRAFT_TTL_MS + 60_000, {}, { id: DRAFTS_JOB });
};

/** Who made an emote picture, for reports. */
export const emoteMaker = async (env: Cloudflare.Env, pictureId: string): Promise<{ ownerId: string; personId: string } | null> => {
  if (!PICTURE_ID_PATTERN.test(pictureId) || !env.DB) return null;
  const row = await env.DB.prepare("SELECT owner_id, person_id FROM social_emote_pictures WHERE picture_id = ?").bind(pictureId).first<{ owner_id: string; person_id: string }>();
  return row ? { ownerId: row.owner_id, personId: row.person_id } : null;
};

const emoteName = () => string({ max: 64 });

/** Stella's side, through the messages tool: list the user's emotes (and their Teams'), or make one from words and keep it. */
export const emotesTool = async (ctx: OwnerContext, action: "emotes" | "make_emote", args: Record<string, unknown>): Promise<string> => {
  if (action === "make_emote") {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) return "Say what the emote shows (`prompt`).";
    const draft = await makeEmote(ctx, { prompt: prompt.slice(0, SOCIAL_EMOTE_LIMITS.promptMaxChars) });
    const wanted = typeof args.name === "string" && args.name.trim() ? foldEmoteName(args.name) : draft.name;
    const valid = SOCIAL_EMOTE_NAME_PATTERN.test(wanted) && !isStandardEmojiName(wanted) ? wanted : draft.name;
    const kept = await keepEmote(ctx, { draftId: draft.draftId, name: freeEmoteName(valid, mineTaken(ctx.db)) });
    return `Made and kept :${kept.name}: (${kept.url}). Writing :${kept.name}: in a message draws it for everyone in that conversation.`;
  }
  const mine = readEmotes(ctx.db);
  const lines = [mine.length ? `Yours: ${mine.map((emote) => `:${emote.name}:`).join(" ")}` : "The user has no emotes of their own yet."];
  const teams = ctx.db.all<{ community_id: string; name: string }>("SELECT community_id, name FROM social_communities ORDER BY name LIMIT 10");
  for (const team of teams) {
    const held = await teamEmotes(ctx, { communityId: team.community_id }).catch(() => null);
    if (held?.emotes.length) lines.push(`Team ${JSON.stringify(inertText(team.name))} (its channels only): ${held.emotes.slice(0, 100).map((emote) => `:${emote.name}:`).join(" ")}`);
  }
  return lines.join("\n");
};

export const socialEmotesDomain = {
  name: "social-emotes",
  migrations: [SOCIAL_EMOTES_MIGRATION],
  calls: {
    "social.makeEmote": { scope: "owner", parse: object({ prompt: string({ min: 1, max: SOCIAL_EMOTE_LIMITS.promptMaxChars }) }), handler: makeEmote },
    "social.keepEmote": { scope: "owner", parse: object({ draftId: string({ max: 40 }), name: emoteName() }), handler: keepEmote },
    "social.addEmote": { scope: "owner", parse: object({ url: string({ max: 400 }), name: emoteName() }), handler: addEmote },
    "social.renameEmote": { scope: "owner", parse: object({ emoteId: string({ max: 40 }), name: emoteName() }), handler: renameEmote },
    "social.deleteEmote": { scope: "owner", parse: object({ emoteId: string({ max: 40 }) }), handler: deleteEmote },
    "social.teamEmotes": { scope: "owner", parse: object({ communityId: string({ min: 26, max: 26 }) }), handler: teamEmotes },
    "social.addTeamEmote": { scope: "owner", parse: object({ communityId: string({ min: 26, max: 26 }), emoteId: string({ max: 40 }) }), handler: addTeamEmote },
    "social.removeTeamEmote": { scope: "owner", parse: object({ communityId: string({ min: 26, max: 26 }), name: emoteName() }), handler: removeTeamEmote },
  },
  views: {
    "social.emotes": { parse: empty(), tables: ["social_emotes"], read: (ctx) => ({ emotes: readMe(ctx.db) ? readEmotes(ctx.db) : [] }) },
  },
  jobs: { [DRAFTS_JOB]: { run: (ctx) => expireDrafts(ctx) } },
  purge: async (ctx) => {
    const drafts = ctx.db.all<{ picture_id: string }>("SELECT picture_id FROM social_emote_drafts");
    await deletePictures(ctx.env, drafts.map((row) => row.picture_id));
    ctx.db.run("DELETE FROM social_emote_drafts");
    ctx.db.run("DELETE FROM social_emotes");
    return { pending: false };
  },
} satisfies OwnerDomain;