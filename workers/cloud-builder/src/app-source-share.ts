import {
  APP_SOURCE_SHARE_MAX_BYTES,
  APP_SOURCE_SHARE_PATH,
  APP_SOURCE_SHARE_SERVED_HEADER,
  type AppSourceShareManifest,
} from "@stella/contracts/backend/app-source";
import { requireCaller } from "./http/caller.js";
import { fail, failRpcError } from "./http/response.js";
import { errorMessage, log } from "./build-session/shared/keys.js";
import { forkName } from "./owner-store/domains/app-source.js";
import { ownerGateStub } from "./rpc-release.js";

// An account's share (see APP_SOURCE_SHARE_PATH): manifest.json names every ref and the segments, seg-<gen>.bundle holds
// what that generation added. The manifest is written only if it is still the one the writer read (R2 etag), so two
// computers pushing at once can't both win: the second gets 409 and syncs again, like a rejected git push.

type ShareEnv = Pick<Cloudflare.Env, "OWNER_GATES" | "CLOUD_BUILDER_PUBLIC_URL" | "APP_BUILDS">;

const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
const MAX_HEAD_BYTES = 2 * 1024 * 1024;
const MAX_REFS = 5_000;
const MAX_BASE = 16;
const REF_NAME = /^refs\/[A-Za-z0-9._\/-]{1,250}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SEGMENT_PATH = /^\/(\d{1,9})-([0-9a-f]{16})\.bundle$/;
const TOO_LARGE = "These changes are too large to share in one go (64 MB at most).";
const FULL =
  "Your shared changes to Stella have reached 2 GB, the most one account keeps. Undo or remove large changes, then share again.";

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

type Head = { refs: Record<string, string>; base: string[] };

const parseHead = (line: Uint8Array): Head | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(line));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const { refs: rawRefs, base: rawBase } = parsed as { refs?: unknown; base?: unknown };
  if (!rawRefs || typeof rawRefs !== "object" || Array.isArray(rawRefs)) return null;
  const entries = Object.entries(rawRefs as Record<string, unknown>);
  if (entries.length > MAX_REFS) return null;
  const refs: Record<string, string> = {};
  for (const [ref, sha] of entries) {
    if (!REF_NAME.test(ref) || ref.includes("..") || typeof sha !== "string" || !SHA.test(sha)) return null;
    refs[ref] = sha;
  }
  const base = rawBase === undefined ? [] : rawBase;
  if (!Array.isArray(base) || base.length > MAX_BASE || !base.every((sha) => typeof sha === "string" && SHA.test(sha))) return null;
  return { refs, base: base as string[] };
};

/**
 * Reads the body's first line (the refs) and hands back the rest unread: a segment goes to R2 as a stream of its
 * declared length, so a push never holds more than the refs line in the Worker's memory.
 */
const readHead = async (
  body: ReadableStream<Uint8Array>,
): Promise<{ head: Uint8Array; rest: Uint8Array; reader: ReadableStreamDefaultReader<Uint8Array> } | null> => {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const newline = value.indexOf(0x0a);
    if (newline >= 0) {
      chunks.push(value.subarray(0, newline));
      const head = new Uint8Array(size + newline);
      let at = 0;
      for (const chunk of chunks) {
        head.set(chunk, at);
        at += chunk.byteLength;
      }
      return { head, rest: value.subarray(newline + 1), reader };
    }
    size += value.byteLength;
    if (size > MAX_HEAD_BYTES) break;
    chunks.push(value);
  }
  await reader.cancel().catch(() => {});
  return null;
};

const streamTo = async (
  bucket: R2Bucket,
  key: string,
  length: number,
  rest: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
) => {
  const fixed = new FixedLengthStream(length);
  const writer = fixed.writable.getWriter();
  const pump = (async () => {
    try {
      if (rest.byteLength) await writer.write(rest);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writer.write(value);
      }
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      throw error;
    }
  })();
  await Promise.all([bucket.put(key, fixed.readable), pump]);
};

const deletePrefix = async (bucket: R2Bucket, name: string) => {
  let cursor: string | undefined;
  do {
    const listing = await bucket.list({ prefix: prefixOf(name), limit: 1000, ...(cursor ? { cursor } : {}) });
    if (listing.objects.length) await bucket.delete(listing.objects.map((o) => o.key));
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);
};

/** Whether the account may still hold data: false once it is closed or being purged (deleted or reset). */
export type StillOpen = () => Promise<boolean>;

const write = async (
  request: Request,
  env: Pick<ShareEnv, "APP_BUILDS">,
  name: string,
  url: URL,
  stillOpen: StillOpen,
): Promise<Response> => {
  const base = Number(url.searchParams.get("base"));
  if (!Number.isInteger(base) || base < 0) return fail(400, "base must be the generation you read.");
  const replace = url.searchParams.get("replace") === "1";
  const length = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isInteger(length) || length <= 0) return fail(411, "Send the share with its length.");
  if (length > MAX_SEGMENT_BYTES + MAX_HEAD_BYTES) return fail(413, TOO_LARGE);

  // Checked before anything is read: a push from a computer that is behind is refused without taking its body.
  const before = await readManifest(env.APP_BUILDS, name);
  if (before.manifest.gen !== base) return Response.json({ error: "The share moved on.", gen: before.manifest.gen }, { status: 409 });

  const read = await readHead(request.body);
  const head = read ? parseHead(read.head) : null;
  if (!read || !head) return fail(400, "The share's refs are missing or not valid.");
  const bytes = length - read.head.byteLength - 1;
  if (bytes < 0) return fail(400, "The share's length doesn't match its body.");
  if (bytes > MAX_SEGMENT_BYTES) return fail(413, TOO_LARGE);
  const kept = replace ? 0 : before.manifest.segments.reduce((sum, s) => sum + s.bytes, 0);
  if (kept + bytes > APP_SOURCE_SHARE_MAX_BYTES) {
    await read.reader.cancel().catch(() => {});
    log("error", "app_source_share_full", { kept, bytes });
    return fail(413, FULL);
  }

  const gen = base + 1;
  const segment = bytes > 0 ? { gen, id: newId(), bytes, ...(head.base.length ? { base: head.base } : {}) } : null;
  if (segment) await streamTo(env.APP_BUILDS, segmentKey(name, gen, segment.id), bytes, read.rest, read.reader);
  else await read.reader.cancel().catch(() => {});

  // Read again just before the conditional write: its etag is what the write is checked against.
  const { manifest, etag } = await readManifest(env.APP_BUILDS, name);
  const next: AppSourceShareManifest = {
    v: 1,
    gen,
    refs: head.refs,
    segments: replace ? (segment ? [segment] : []) : [...manifest.segments, ...(segment ? [segment] : [])],
    updatedAt: Date.now(),
  };
  const written =
    manifest.gen === base
      ? await env.APP_BUILDS.put(manifestKey(name), JSON.stringify(next), {
          httpMetadata: { contentType: "application/json" },
          onlyIf: etag ? { etagMatches: etag } : new Headers({ "if-none-match": "*" }),
        })
      : null;
  if (!written) {
    if (segment) await env.APP_BUILDS.delete(segmentKey(name, gen, segment.id)).catch(() => {});
    const now = await readManifest(env.APP_BUILDS, name);
    return Response.json({ error: "The share moved on.", gen: now.manifest.gen }, { status: 409 });
  }
  // A push that ran across the account's deletion: the purge may have listed this prefix before the write landed.
  if (!(await stillOpen())) {
    await deletePrefix(env.APP_BUILDS, name);
    log("error", "app_source_share_after_close", { gen });
    return fail(410, "This account was deleted; nothing was kept.");
  }
  if (replace) {
    const keptIds = new Set(next.segments.map((s) => s.id));
    const gone = manifest.segments.filter((s) => !keptIds.has(s.id)).map((s) => segmentKey(name, s.gen, s.id));
    if (gone.length) await env.APP_BUILDS.delete(gone).catch(() => {});
  }
  log("info", "app_source_share_written", { gen, bytes, refs: Object.keys(head.refs).length, replace });
  return Response.json({ gen }, { headers: { "cache-control": "no-store" } });
};

export const handleAppSourceShare = async (
  request: Request,
  env: ShareEnv,
): Promise<Response | null> => {
  const url = new URL(request.url);
  if (url.pathname !== APP_SOURCE_SHARE_PATH && !url.pathname.startsWith(`${APP_SOURCE_SHARE_PATH}/`)) return null;
  const verified = await requireCaller(request, env);
  let answer: Response;
  if (!verified.ok) answer = failRpcError(verified.error);
  else {
    const ownerId = verified.caller.ownerId;
    const stillOpen: StillOpen = async () => {
      const status = await ownerGateStub(env.OWNER_GATES, ownerId).deletionStatus();
      return !status.closed && !status.purging;
    };
    answer = await serveShare(request, env, await forkName(ownerId), stillOpen);
  }
  const marked = new Response(answer.body, answer);
  marked.headers.set(APP_SOURCE_SHARE_SERVED_HEADER, "1");
  return marked;
};

/** The share named `name` (the caller's, once signed in). */
export const serveShare = async (
  request: Request,
  env: Pick<ShareEnv, "APP_BUILDS">,
  name: string,
  stillOpen: StillOpen,
): Promise<Response> => {
  const url = new URL(request.url);
  try {
    const rest = url.pathname.slice(APP_SOURCE_SHARE_PATH.length);
    if (rest === "" && request.method === "GET") {
      const { manifest } = await readManifest(env.APP_BUILDS, name);
      return Response.json(manifest, { headers: { "cache-control": "no-store" } });
    }
    if (rest === "" && request.method === "POST") {
      if (!(await stillOpen())) return fail(410, "This account was deleted.");
      return await write(request, env, name, url, stillOpen);
    }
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