import {
  APP_SOURCE_SHARE_PATH,
  APP_SOURCE_SHARE_SERVED_HEADER,
  type AppSourceShareManifest,
} from "@stella/contracts/backend/app-source";
import { readBodyBytes } from "./http/body.js";
import { requireCaller } from "./http/caller.js";
import { fail, failRpcError } from "./http/response.js";
import { errorMessage, log } from "./build-session/shared/keys.js";
import { forkName } from "./owner-store/domains/app-source.js";

// An account's share (see APP_SOURCE_SHARE_PATH): manifest.json names every ref and the segments, seg-<gen>.bundle holds
// what that generation added. The manifest is written only if it is still the one the writer read (R2 etag), so two
// computers pushing at once can't both win: the second gets 409 and syncs again, like a rejected git push.

type ShareEnv = Pick<Cloudflare.Env, "OWNER_GATES" | "CLOUD_BUILDER_PUBLIC_URL" | "APP_BUILDS">;

const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
const MAX_REFS_BYTES = 2 * 1024 * 1024;
const MAX_REFS = 5_000;
const REF_NAME = /^refs\/[A-Za-z0-9._\/-]{1,250}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SEGMENT_PATH = /^\/(\d{1,9})-([0-9a-f]{16})\.bundle$/;

const prefixOf = (name: string) => `app-share/${name}/`;
const manifestKey = (name: string) => `${prefixOf(name)}manifest.json`;
const segmentKey = (name: string, gen: number, id: string) => `${prefixOf(name)}seg-${gen}-${id}.bundle`;
const newId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");

const EMPTY: AppSourceShareManifest = { v: 1, gen: 0, refs: {}, segments: [], updatedAt: null };

const readManifest = async (
  bucket: R2Bucket,
  name: string,
): Promise<{ manifest: AppSourceShareManifest; etag: string | null }> => {
  const object = await bucket.get(manifestKey(name));
  if (!object) return { manifest: EMPTY, etag: null };
  return { manifest: (await object.json()) as AppSourceShareManifest, etag: object.etag };
};

const parseRefs = (line: Uint8Array): Record<string, string> | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(line));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > MAX_REFS) return null;
  const refs: Record<string, string> = {};
  for (const [ref, sha] of entries) {
    if (!REF_NAME.test(ref) || ref.includes("..") || typeof sha !== "string" || !SHA.test(sha)) return null;
    refs[ref] = sha;
  }
  return refs;
};

const write = async (
  request: Request,
  env: Pick<ShareEnv, "APP_BUILDS">,
  name: string,
  url: URL,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<Response> => {
  const base = Number(url.searchParams.get("base"));
  if (!Number.isInteger(base) || base < 0) return fail(400, "base must be the generation you read.");
  const replace = url.searchParams.get("replace") === "1";
  const read = await readBodyBytes(request, MAX_SEGMENT_BYTES + MAX_REFS_BYTES);
  if (!read.ok) return fail(read.status, read.status === 413 ? "These changes are too large to share." : read.error);
  // The body is the refs as one JSON line, then the segment's bundle.
  const newline = read.value.subarray(0, MAX_REFS_BYTES).indexOf(0x0a);
  const refs = newline < 0 ? null : parseRefs(read.value.subarray(0, newline));
  if (!refs) return fail(400, "The share's refs are missing or not valid.");
  const body = { value: read.value.subarray(newline + 1) };
  if (body.value.byteLength > MAX_SEGMENT_BYTES) return fail(413, "These changes are too large to share.");

  const { manifest, etag } = await readManifest(env.APP_BUILDS, name);
  if (manifest.gen !== base) return Response.json({ error: "The share moved on.", gen: manifest.gen }, { status: 409 });
  const gen = base + 1;
  const segment = body.value.byteLength > 0 ? { gen, id: newId(), bytes: body.value.byteLength } : null;
  if (segment) await env.APP_BUILDS.put(segmentKey(name, gen, segment.id), body.value);
  const next: AppSourceShareManifest = {
    v: 1,
    gen,
    refs,
    segments: replace ? (segment ? [segment] : []) : [...manifest.segments, ...(segment ? [segment] : [])],
    updatedAt: Date.now(),
  };
  const written = await env.APP_BUILDS.put(manifestKey(name), JSON.stringify(next), {
    httpMetadata: { contentType: "application/json" },
    onlyIf: etag ? { etagMatches: etag } : new Headers({ "if-none-match": "*" }),
  });
  if (!written) {
    if (segment) waitUntil(env.APP_BUILDS.delete(segmentKey(name, gen, segment.id)).catch(() => {}));
    const now = await readManifest(env.APP_BUILDS, name);
    return Response.json({ error: "The share moved on.", gen: now.manifest.gen }, { status: 409 });
  }
  if (replace) {
    const kept = new Set(next.segments.map((s) => s.id));
    const gone = manifest.segments.filter((s) => !kept.has(s.id)).map((s) => segmentKey(name, s.gen, s.id));
    if (gone.length) waitUntil(env.APP_BUILDS.delete(gone).catch(() => {}));
  }
  log("info", "app_source_share_written", { gen, bytes: segment?.bytes ?? 0, refs: Object.keys(refs).length, replace });
  return Response.json({ gen }, { headers: { "cache-control": "no-store" } });
};

export const handleAppSourceShare = async (
  request: Request,
  env: ShareEnv,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<Response | null> => {
  const url = new URL(request.url);
  if (url.pathname !== APP_SOURCE_SHARE_PATH && !url.pathname.startsWith(`${APP_SOURCE_SHARE_PATH}/`)) return null;
  const verified = await requireCaller(request, env);
  const answer = verified.ok
    ? await serveShare(request, env, await forkName(verified.caller.ownerId), waitUntil)
    : failRpcError(verified.error);
  const marked = new Response(answer.body, answer);
  marked.headers.set(APP_SOURCE_SHARE_SERVED_HEADER, "1");
  return marked;
};

/** The share named `name` (the caller's, once signed in). */
export const serveShare = async (
  request: Request,
  env: Pick<ShareEnv, "APP_BUILDS">,
  name: string,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<Response> => {
  const url = new URL(request.url);
  try {
    const rest = url.pathname.slice(APP_SOURCE_SHARE_PATH.length);
    if (rest === "" && request.method === "GET") {
      const { manifest } = await readManifest(env.APP_BUILDS, name);
      return Response.json(manifest, { headers: { "cache-control": "no-store" } });
    }
    if (rest === "" && request.method === "POST") return await write(request, env, name, url, waitUntil);
    const segment = SEGMENT_PATH.exec(rest);
    if (segment && request.method === "GET") {
      const object = await env.APP_BUILDS.get(segmentKey(name, Number(segment[1]), segment[2]!));
      if (!object) return fail(404, "That part of the share is gone; read the share again.");
      return new Response(object.body, {
        headers: {
          "content-type": "application/x-git-bundle",
          "content-length": String(object.size),
          "cache-control": "no-store",
        },
      });
    }
    return fail(405, "Method not allowed");
  } catch (error) {
    log("error", "app_source_share_failed", { message: errorMessage(error) });
    return Response.json(
      { error: "The share isn't available right now.", retryable: true },
      { status: 503, headers: { "retry-after": "10" } },
    );
  }
};

/** Removes an account's share (account deletion). */
export const deleteAppSourceShare = async (bucket: R2Bucket, ownerId: string): Promise<void> => {
  const prefix = prefixOf(await forkName(ownerId));
  let cursor: string | undefined;
  do {
    const listing = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    if (listing.objects.length) await bucket.delete(listing.objects.map((o) => o.key));
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);
};