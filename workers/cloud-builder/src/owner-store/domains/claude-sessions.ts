import {
  CLAUDE_SESSION_APPEND_MAX_BODY_BYTES,
  CLAUDE_SESSION_CHAIN_GENESIS,
  CLAUDE_SESSION_CHUNK_MAX_BYTES,
  CLAUDE_SESSION_CHUNK_PATH,
  CLAUDE_SESSION_CONFLICT_REASON,
  CLAUDE_SESSION_ENGINES,
  CLAUDE_SESSION_MAX_FILES,
  CLAUDE_SESSION_STALE_LEASE_REASON,
  CLAUDE_SESSION_SUPERSEDES_MAX,
  claudeSessionChainInput,
  isClaudeSessionFilePath,
  isClaudeSessionId,
  type ClaudeSessionAppendArgs,
  type ClaudeSessionCalls,
  type ClaudeSessionChunkRef,
  type ClaudeSessionFileHead,
  type ClaudeSessionManifest,
  type ClaudeSessionSyncTag,
} from "@stella/contracts/backend/claude-sessions";
import { array, boolean, literal, number, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { assertHistoryWrite, historyDisagreement } from "../history-owner.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { OwnerContext, OwnerDb, OwnerDomain } from "../registry.js";
import { sha256BytesHex, sha256Hex } from "../../hash.js";
import { builderServiceSecret } from "../../secret-rotation.js";

const CHUNK_URL_TTL_MS = 5 * 60_000;
const CHUNK_TOKEN_DOMAIN = "stella.claude-session-chunk.v1";
const chunkHmacKeyCache = new Map<string, Promise<CryptoKey>>();

const chunkHmacKey = async (secret: string, usage: "sign" | "verify"): Promise<CryptoKey> => {
  const key = `${usage}:${secret}`;
  const cached = chunkHmacKeyCache.get(key);
  if (cached) return cached;
  const imported = crypto.subtle
    .importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage])
    .catch((err) => {
      chunkHmacKeyCache.delete(key);
      throw err;
    });
  if (chunkHmacKeyCache.size >= 16) chunkHmacKeyCache.clear();
  chunkHmacKeyCache.set(key, imported);
  return imported;
};

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
};

const fromBase64Url = (value: string): Uint8Array | null => {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  try {
    const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
};

export const signClaudeSessionChunkToken = async (args: {
  secret: string;
  ownerId: string;
  objectKey: string;
  encoding: "gzip" | "identity";
  now: number;
}): Promise<string> => {
  const payload = toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        o: args.ownerId,
        k: args.objectKey,
        e: args.encoding,
        x: args.now + CHUNK_URL_TTL_MS,
      }),
    ),
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    await chunkHmacKey(args.secret, "sign"),
    new TextEncoder().encode(`${CHUNK_TOKEN_DOMAIN}.${payload}`),
  );
  return `${payload}.${toBase64Url(new Uint8Array(sig))}`;
};

export const verifyClaudeSessionChunkToken = async (args: {
  secrets: readonly string[];
  token: string;
  now: number;
}): Promise<{ ownerId: string; objectKey: string; encoding: "gzip" | "identity" } | null> => {
  const [payload, sig, extra] = args.token.split(".");
  if (!payload || !sig || extra) return null;
  const sigBytes = fromBase64Url(sig);
  const payloadBytes = fromBase64Url(payload);
  if (!sigBytes || !payloadBytes || sigBytes.byteLength !== 32) return null;
  const msg = new TextEncoder().encode(`${CHUNK_TOKEN_DOMAIN}.${payload}`);
  let ok = false;
  for (const secret of args.secrets) {
    if (!secret) continue;
    if (await crypto.subtle.verify("HMAC", await chunkHmacKey(secret, "verify"), sigBytes, msg)) {
      ok = true;
      break;
    }
  }
  if (!ok) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payloadBytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (
    typeof parsed.o !== "string" ||
    !parsed.o ||
    typeof parsed.k !== "string" ||
    !parsed.k ||
    (parsed.e !== "gzip" && parsed.e !== "identity") ||
    typeof parsed.x !== "number" ||
    !Number.isFinite(parsed.x) ||
    parsed.x <= args.now
  ) {
    return null;
  }
  return { ownerId: parsed.o, objectKey: parsed.k, encoding: parsed.e };
};

export const CLAUDE_SESSIONS_MIGRATION = {
  id: "claude-sessions.1-init",
  statements: [
    `CREATE TABLE claude_sessions (
       thread_id TEXT NOT NULL,
       session_id TEXT NOT NULL,
       conversation_id TEXT NOT NULL,
       device_id TEXT NOT NULL,
       cli_version TEXT NOT NULL,
       engine TEXT NOT NULL,
       origin_cwd TEXT NOT NULL,
       journal_cursor TEXT,
       journal_seq INTEGER,
       lease_epoch INTEGER,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (thread_id, session_id)
     )`,
    `CREATE INDEX idx_claude_sessions_thread_updated
       ON claude_sessions(thread_id, updated_at)`,
    `CREATE TABLE claude_session_files (
       thread_id TEXT NOT NULL,
       session_id TEXT NOT NULL,
       path TEXT NOT NULL,
       generation INTEGER NOT NULL,
       length INTEGER NOT NULL,
       chain TEXT NOT NULL,
       chunk_count INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (thread_id, session_id, path)
     )`,
    `CREATE TABLE claude_session_chunks (
       thread_id TEXT NOT NULL,
       session_id TEXT NOT NULL,
       path TEXT NOT NULL,
       generation INTEGER NOT NULL,
       chunk_index INTEGER NOT NULL,
       offset INTEGER NOT NULL,
       length INTEGER NOT NULL,
       sha256 TEXT NOT NULL,
       chain TEXT NOT NULL,
       object_key TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (thread_id, session_id, path, generation, chunk_index)
     )`,
    `CREATE INDEX idx_claude_session_chunks_offset
       ON claude_session_chunks(thread_id, session_id, path, generation, offset)`,
  ],
};

export const CLAUDE_SESSIONS_LEAN_MIGRATION = {
  id: "claude-sessions.2-lean-commit",
  statements: ["DROP INDEX IF EXISTS idx_claude_session_chunks_offset"],
};

export const CLAUDE_SESSIONS_CHUNK_ENCODING_MIGRATION = {
  id: "claude-sessions.3-chunk-encoding",
  statements: ["ALTER TABLE claude_session_chunks ADD COLUMN encoding TEXT"],
};

export const CLAUDE_SESSIONS_SUPERSEDED_MIGRATION = {
  id: "claude-sessions.4-superseded",
  statements: [
    `CREATE TABLE claude_session_supersessions (
       thread_id TEXT NOT NULL,
       session_id TEXT NOT NULL,
       superseded_by TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (thread_id, session_id)
     )`,
  ],
};

const GZIP_MIN_SAVING = 0.1;

const SESSION_TOUCH_MS = 60_000;

const HEX_SHA256 = /^[0-9a-f]{64}$/;

const threadIdArg = string({ min: 1, max: 512 });
const sessionIdArg = string({ min: 1, max: 128 });

const tagShapeOf = () => ({
  threadId: string({ min: 1, max: 512 }),
  conversationId: string({ min: 1, max: 512 }),
  sessionId: sessionIdArg,
  deviceId: string({ min: 1, max: 512 }),
  cliVersion: string({ min: 1, max: 128 }),
  engine: literal(...CLAUDE_SESSION_ENGINES),
  originCwd: string({ min: 1, max: 4_096 }),
  journalCursor: optional(string({ min: 1, max: 512 })),
  journalSeq: optional(number({ int: true, min: -1 })),
  leaseEpoch: optional(number({ int: true, min: 0 })),
  erasedEpoch: optional(number({ int: true, min: 0 })),
  supersededBy: optional(string({ min: 1, max: 128 })),
});
const tagShape = tagShapeOf();

type SessionRow = {
  thread_id: string;
  session_id: string;
  conversation_id: string;
  device_id: string;
  cli_version: string;
  engine: string;
  origin_cwd: string;
  journal_cursor: string | null;
  journal_seq: number | null;
  lease_epoch: number | null;
  updated_at: number;
};

type FileRow = {
  path: string;
  generation: number;
  length: number;
  chain: string;
  chunk_count: number;
};

type ChunkRow = {
  chunk_index: number;
  offset: number;
  length: number;
  sha256: string;
  chain: string;
  object_key: string;
  encoding: string | null;
};

type ChunkEncoding = "gzip";

const bucketOf = (ctx: OwnerContext): R2Bucket => {
  const bucket = ctx.env.CONVERSATION_ARCHIVE;
  if (!bucket) {
    throw new RpcError("UNAVAILABLE", "Session sync isn't available right now.");
  }
  return bucket;
};

export const ownerPrefix = async (ownerId: string): Promise<string> =>
  `conversations/${await sha256Hex(ownerId)}/claude-code-sessions/v1/`;

const chunkObjectKey = async (
  ownerId: string,
  args: Omit<ClaudeSessionAppendArgs, "data">,
): Promise<string> =>
  [
    (await ownerPrefix(ownerId)).replace(/\/$/, ""),
    await sha256Hex(args.threadId),
    args.sessionId,
    String(args.generation),
    (await sha256Hex(args.path)).slice(0, 40),
    `${args.offset}-${args.chain.slice(0, 24)}`,
  ].join("/");

// Before sealing, a short chunk lives in the same transaction as its index.
// After sealing the signed name itself carries the range. A client still sees
// exactly one raw/gzip chunk, including through a v1 signed URL.
const rangeKey = /^(.*)#(\d+):(\d+)$/;
export const readSessionObject = (bucket: R2Bucket, key: string): Promise<R2ObjectBody | null> => {
  const range = rangeKey.exec(key);
  return range ? bucket.get(range[1]!, { range: {offset: Number(range[2]), length: Number(range[3])} }) : bucket.get(key);
};

export const packSessionTail = async (ctx: OwnerContext): Promise<boolean> => {
  const group = ctx.db.one<{group_id: string}>('SELECT group_id FROM session_tail LIMIT 1');
  if (!group) return false;
  const chunks = ctx.db.all<{key: string; bytes: ArrayBuffer}>(
    'SELECT key, bytes FROM session_tail WHERE group_id = ? ORDER BY rowid LIMIT 128', group.group_id);
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.bytes.byteLength, 0));
  let position = 0;
  for (const c of chunks) {
    body.set(new Uint8Array(c.bytes), position);
    position += c.bytes.byteLength;
  }
  const key = `${ctx.historyPrefix}chunks/${crypto.randomUUID()}`;
  const bucket = bucketOf(ctx);
  await bucket.put(key, body);
  const saved = await bucket.get(key);
  if (!saved || await sha256BytesHex(new Uint8Array(await saved.arrayBuffer())) !== await sha256BytesHex(body)) {
    throw new Error('Session bundle readback failed');
  }
  ctx.storage.transactionSync(() => {
    let offset = 0;
    for (const c of chunks) {
      ctx.db.run("UPDATE claude_session_chunks SET object_key = ? WHERE object_key GLOB 'tail:*' AND object_key = ?",
        `${key}#${offset}:${c.bytes.byteLength}`, c.key);
      ctx.db.run('DELETE FROM session_tail WHERE key = ?', c.key);
      offset += c.bytes.byteLength;
    }
  });
  return true;
};
const decodeBase64 = (value: string): Uint8Array => {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new RpcError("BAD_REQUEST", "data must be base64.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

const transform = async (
  bytes: Uint8Array,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

const gzipWhenSmaller = async (
  bytes: Uint8Array,
): Promise<{ body: Uint8Array; encoding?: ChunkEncoding }> => {
  const gzipped = await transform(bytes, new CompressionStream("gzip"));
  return gzipped.byteLength <= bytes.byteLength * (1 - GZIP_MIN_SAVING)
    ? { body: gzipped, encoding: "gzip" }
    : { body: bytes };
};

const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
};

const assertTag = (tag: ClaudeSessionSyncTag): void => {
  if (!isClaudeSessionId(tag.sessionId)) {
    throw new RpcError("BAD_REQUEST", "sessionId must be well-formed.");
  }
  if (tag.supersededBy !== undefined && (!isClaudeSessionId(tag.supersededBy) || tag.supersededBy === tag.sessionId)) {
    throw new RpcError("BAD_REQUEST", "supersededBy must name another session.");
  }
};

const assertLease = (db: OwnerDb, tag: ClaudeSessionSyncTag): void => {
  if (tag.supersededBy !== undefined) {
    // Only a session that began as a second version: one stored on its own may be the one in use, and stays that.
    if (
      db.one("SELECT 1 FROM claude_sessions WHERE thread_id = ? AND session_id = ?", tag.threadId, tag.sessionId) &&
      !db.one("SELECT 1 FROM claude_session_supersessions WHERE thread_id = ? AND session_id = ?", tag.threadId, tag.sessionId)
    ) {
      throw new RpcError("CONFLICT", "This session is stored on its own, not as a second version.", {
        reason: CLAUDE_SESSION_CONFLICT_REASON,
      });
    }
    return;
  }
  if (tag.leaseEpoch === undefined) return;
  const row = db.one<{ epoch: number | null }>(
    "SELECT MAX(lease_epoch) AS epoch FROM claude_sessions WHERE thread_id = ?",
    tag.threadId,
  );
  if (row?.epoch !== null && row?.epoch !== undefined && row.epoch > tag.leaseEpoch) {
    throw new RpcError("CONFLICT", "A newer run owns this session.", {
      reason: CLAUDE_SESSION_STALE_LEASE_REASON,
    });
  }
};

const supersede = (ctx: OwnerContext, threadId: string, sessionId: string, by: string): void => {
  ctx.db.run(
    `INSERT INTO claude_session_supersessions (thread_id, session_id, superseded_by, created_at)
     VALUES (?, ?, ?, ?) ON CONFLICT (thread_id, session_id) DO NOTHING`,
    threadId,
    sessionId,
    by,
    ctx.now,
  );
};

const upsertSession = (ctx: OwnerContext, tag: ClaudeSessionSyncTag): void => {
  const { db, now } = ctx;
  // In the same transaction as its first row, so a kept second version is never the thread's newest session.
  if (tag.supersededBy !== undefined) supersede(ctx, tag.threadId, tag.sessionId, tag.supersededBy);
  const current = db.one<SessionRow>(
    `SELECT thread_id, session_id, conversation_id, device_id, cli_version, engine,
            origin_cwd, journal_cursor, journal_seq, lease_epoch, updated_at
       FROM claude_sessions WHERE thread_id = ? AND session_id = ?`,
    tag.threadId,
    tag.sessionId,
  );
  if (current && current.conversation_id !== tag.conversationId) {
    historyDisagreement(ctx, "A session cannot change conversations.");
  }
  if (
    current &&
    now - current.updated_at < SESSION_TOUCH_MS &&
    current.conversation_id === tag.conversationId &&
    current.device_id === tag.deviceId &&
    current.cli_version === tag.cliVersion &&
    current.engine === tag.engine &&
    current.origin_cwd === tag.originCwd &&
    (tag.journalCursor === undefined || current.journal_cursor === tag.journalCursor) &&
    (tag.journalSeq === undefined || current.journal_seq === tag.journalSeq) &&
    (tag.leaseEpoch === undefined || (current.lease_epoch ?? -1) >= tag.leaseEpoch)
  ) {
    return;
  }
  db.run(
    `INSERT INTO claude_sessions (
       thread_id, session_id, conversation_id, device_id, cli_version, engine,
       origin_cwd, journal_cursor, journal_seq, lease_epoch, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (thread_id, session_id) DO UPDATE SET
       conversation_id = excluded.conversation_id,
       device_id = excluded.device_id,
       cli_version = excluded.cli_version,
       engine = excluded.engine,
       origin_cwd = excluded.origin_cwd,
       journal_cursor = COALESCE(excluded.journal_cursor, claude_sessions.journal_cursor),
       journal_seq = COALESCE(excluded.journal_seq, claude_sessions.journal_seq),
       lease_epoch = MAX(COALESCE(excluded.lease_epoch, -1), COALESCE(claude_sessions.lease_epoch, -1)),
       updated_at = excluded.updated_at`,
    tag.threadId,
    tag.sessionId,
    tag.conversationId,
    tag.deviceId,
    tag.cliVersion,
    tag.engine,
    tag.originCwd,
    tag.journalCursor ?? null,
    tag.journalSeq ?? null,
    tag.leaseEpoch ?? null,
    now,
    now,
  );
};

const readFile = (db: OwnerDb, args: Omit<ClaudeSessionAppendArgs, "data">): FileRow | null => {
  const file = db.one<FileRow>(
    `SELECT path, generation, length, chain, chunk_count FROM claude_session_files
      WHERE thread_id = ? AND session_id = ? AND path = ?`,
    args.threadId,
    args.sessionId,
    args.path,
  );
  if (!file) return null;
  const tail = db.one<{ offset: number; length: number; chain: string; chunk_index: number }>(
    `SELECT offset, length, chain, chunk_index FROM claude_session_chunks
      WHERE thread_id = ? AND session_id = ? AND path = ? AND generation = ?
      ORDER BY chunk_index DESC LIMIT 1`,
    args.threadId,
    args.sessionId,
    file.path,
    file.generation,
  );
  return tail
    ? {
        path: file.path,
        generation: file.generation,
        length: tail.offset + tail.length,
        chain: tail.chain,
        chunk_count: tail.chunk_index + 1,
      }
    : file;
};

const headOf = (file: FileRow): ClaudeSessionFileHead => ({
  path: file.path,
  generation: file.generation,
  length: file.length,
  chain: file.chain,
});

type Placement =
  | { kind: "create" }
  | { kind: "extend"; file: FileRow }
  | { kind: "reset"; file: FileRow }
  | { kind: "replay"; file: FileRow }
  | { kind: "conflict"; file: FileRow };

const placeChunk = (db: OwnerDb, args: Omit<ClaudeSessionAppendArgs, "data">): Placement => {
  const file = readFile(db, args);
  if (!file) {
    if (args.offset !== 0 || args.prevChain !== CLAUDE_SESSION_CHAIN_GENESIS) {
      throw new RpcError("CONFLICT", "This session file was never started here.", {
        reason: CLAUDE_SESSION_CONFLICT_REASON,
      });
    }
    return { kind: "create" };
  }
  if (args.generation === file.generation) {
    if (args.offset === file.length && args.prevChain === file.chain) {
      return { kind: "extend", file };
    }
    const existing = db.one<{ sha256: string; chain: string }>(
      `SELECT sha256, chain FROM claude_session_chunks
        WHERE thread_id = ? AND session_id = ? AND path = ? AND generation = ? AND offset = ?`,
      args.threadId,
      args.sessionId,
      args.path,
      args.generation,
      args.offset,
    );
    if (existing && existing.sha256 === args.sha256 && existing.chain === args.chain) {
      return { kind: "replay", file };
    }
    return { kind: "conflict", file };
  }
  if (
    args.generation === file.generation + 1 &&
    args.offset === 0 &&
    args.prevChain === CLAUDE_SESSION_CHAIN_GENESIS
  ) {
    return { kind: "reset", file };
  }
  return { kind: "conflict", file };
};

const fileCount = (db: OwnerDb, args: { threadId: string; sessionId: string }): number =>
  db.one<{ count: number }>(
    "SELECT COUNT(*) AS count FROM claude_session_files WHERE thread_id = ? AND session_id = ?",
    args.threadId,
    args.sessionId,
  )?.count ?? 0;

export type StagedClaudeSessionChunk = Omit<ClaudeSessionAppendArgs, "data"> & {
  length: number;
  objectKey: string;
  encoding?: ChunkEncoding;
};

const chunkShape = () => ({
  ...tagShapeOf(),
  path: string({ min: 1, max: 1_024 }),
  generation: number({ int: true, min: 1 }),
  offset: number({ int: true, min: 0 }),
  prevChain: string({ min: 64, max: 64 }),
  sha256: string({ min: 64, max: 64 }),
  chain: string({ min: 64, max: 64 }),
});

const appendParser = object({
  ...chunkShape(),
  data: string({ min: 1, max: CLAUDE_SESSION_APPEND_MAX_BODY_BYTES }),
});

const stagedParser = object({
  ...chunkShape(),
  length: number({ int: true, min: 1, max: CLAUDE_SESSION_CHUNK_MAX_BYTES }),
  objectKey: string({ min: 1, max: 1_024 }),
  encoding: optional(literal("gzip")),
});

const assertAppendShape = (args: Omit<ClaudeSessionAppendArgs, "data">): void => {
  assertTag(args);
  if (!isClaudeSessionFilePath(args.sessionId, args.path)) {
    throw new RpcError("BAD_REQUEST", "path must be a file of this session.");
  }
  if (!HEX_SHA256.test(args.sha256) || !HEX_SHA256.test(args.chain) || !HEX_SHA256.test(args.prevChain)) {
    throw new RpcError("BAD_REQUEST", "Hashes must be lowercase SHA-256 hex.");
  }
};

export const stageClaudeSessionChunk = async (
  env: { CONVERSATION_ARCHIVE?: R2Bucket },
  ownerId: string,
  raw: unknown,
  options: { raw?: boolean; prepare?: (bytes: Uint8Array) => void; prefix?: string; buffer?: (bytes: Uint8Array) => string } = {},
): Promise<StagedClaudeSessionChunk> => {
  const { data, ...args } = appendParser(raw) as ClaudeSessionAppendArgs;
  assertAppendShape(args);
  const bytes = decodeBase64(data);
  if (bytes.byteLength === 0 || bytes.byteLength > CLAUDE_SESSION_CHUNK_MAX_BYTES) {
    throw new RpcError("BAD_REQUEST", "Chunk size is out of range.");
  }
  if ((await sha256BytesHex(bytes)) !== args.sha256) {
    throw new RpcError("BAD_REQUEST", "Chunk bytes don't match their hash.");
  }
  if ((await sha256Hex(claudeSessionChainInput(args.prevChain, args.sha256))) !== args.chain) {
    throw new RpcError("BAD_REQUEST", "Chunk chain doesn't follow its predecessor.");
  }
  const bucket = env.CONVERSATION_ARCHIVE;
  if (!bucket) throw new RpcError("UNAVAILABLE", "Session sync isn't available right now.");
  const stored = options.raw ? { body: bytes } : await gzipWhenSmaller(bytes);
  const buffered = options.buffer && stored.body.length <= 32 * 1024 ? options.buffer(stored.body) : undefined;
  // Keep standalone chunk retries idempotent as well as small buffered ones.
  const objectKey = buffered ?? (options.prefix
    ? options.prefix + "chunks/" + await sha256Hex(await chunkObjectKey(ownerId, args))
    : await chunkObjectKey(ownerId, args));
  if (options.prepare) options.prepare(stored.body);
  else if (!buffered) await bucket.put(objectKey, stored.body);
  return {
    ...args,
    length: bytes.byteLength,
    objectKey,
    ...(stored.encoding ? { encoding: stored.encoding } : {}),
  };
};

type CommitResult = {
  head: ClaudeSessionCalls["claudeSessions.append"]["result"];
  retired: string[];
};

const insertChunk = (ctx: OwnerContext, args: StagedClaudeSessionChunk, chunkIndex: number): void => {
  ctx.db.run(
    `INSERT INTO claude_session_chunks (
       thread_id, session_id, path, generation, chunk_index, offset, length,
       sha256, chain, object_key, created_at, encoding
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args.threadId,
    args.sessionId,
    args.path,
    args.generation,
    chunkIndex,
    args.offset,
    args.length,
    args.sha256,
    args.chain,
    args.objectKey,
    ctx.now,
    args.encoding ?? null,
  );
};

// A plain CONFLICT retries on released desktops. The existing session-conflict
// reason marks this session diverged without losing its files or retrying it.
export const sessionErased = () =>
  new RpcError("CONFLICT", "This session was erased.", { reason: CLAUDE_SESSION_CONFLICT_REASON });

const commitStagedChunk = (ctx: OwnerContext, args: StagedClaudeSessionChunk): CommitResult => {
  assertAppendShape(args);
  if (!ctx.historyPrefix) assertHistoryWrite(ctx, args.threadId, args.conversationId, args.deviceId, args.supersededBy !== undefined);
  if (!ctx.historyPrefix && ctx.db.one('SELECT 1 FROM history_deletions WHERE thread_id = ?', args.threadId)) {
    throw sessionErased();
  }
  enforceOwnerRateLimit(
    ctx.db,
    ctx.now,
    "claudeSessions.append",
    { count: 1_200, windowMs: 60_000 },
    "Session sync is going too fast. It will retry shortly.",
  );
  assertLease(ctx.db, args);
  const length = args.offset + args.length;
  const head = { path: args.path, generation: args.generation, length, chain: args.chain };
  const placement = placeChunk(ctx.db, args);
  if (placement.kind === "replay") {
    upsertSession(ctx, args);
    return { head, retired: [] };
  }
  if (placement.kind === "conflict") {
    throw new RpcError("CONFLICT", "The cloud copy of this session moved on.", {
      reason: CLAUDE_SESSION_CONFLICT_REASON,
    });
  }
  if (placement.kind === "create" && fileCount(ctx.db, args) >= CLAUDE_SESSION_MAX_FILES) {
    throw new RpcError("BAD_REQUEST", "This session has too many files to sync.");
  }
  const retired: string[] = [];
  if (placement.kind === "reset") {
    for (const row of ctx.db.all<{ object_key: string }>(
      `SELECT object_key FROM claude_session_chunks
        WHERE thread_id = ? AND session_id = ? AND path = ? AND generation < ?`,
      args.threadId,
      args.sessionId,
      args.path,
      args.generation,
    )) {
      retired.push(row.object_key);
    }
    ctx.db.run(
      `DELETE FROM claude_session_chunks
        WHERE thread_id = ? AND session_id = ? AND path = ? AND generation < ?`,
      args.threadId,
      args.sessionId,
      args.path,
      args.generation,
    );
  }
  const chunkIndex = placement.kind === "extend" ? placement.file.chunk_count : 0;
  if (placement.kind === "extend") {
    insertChunk(ctx, args, chunkIndex);
    upsertSession(ctx, args);
    return { head, retired };
  }
  insertChunk(ctx, args, chunkIndex);
  ctx.db.run(
    `INSERT INTO claude_session_files (
       thread_id, session_id, path, generation, length, chain, chunk_count, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (thread_id, session_id, path) DO UPDATE SET
       generation = excluded.generation,
       length = excluded.length,
       chain = excluded.chain,
       chunk_count = excluded.chunk_count,
       updated_at = excluded.updated_at`,
    args.threadId,
    args.sessionId,
    args.path,
    args.generation,
    length,
    args.chain,
    chunkIndex + 1,
    ctx.now,
  );
  upsertSession(ctx, args);
  return { head, retired };
};

const appendChunk = async (
  ctx: OwnerContext,
  args: ClaudeSessionAppendArgs,
): Promise<ClaudeSessionCalls["claudeSessions.append"]["result"]> => {
  let buffered: Uint8Array | undefined;
  const staged = await stageClaudeSessionChunk(ctx.env, ctx.ownerId, args, ctx.historyPrefix ? {
    prefix: ctx.historyPrefix,
    buffer: bytes => { buffered = bytes; return 'tail:' + crypto.randomUUID(); },
  } : {});
  const {head, retired} = commitBuffered(ctx, staged, buffered);
  if (retired.length > 0) await bucketOf(ctx).delete(retired).catch(() => undefined);
  return head;
};

const commitPrepared = async (ctx: OwnerContext, raw: unknown): Promise<CommitResult | { upload: string; prefix: string | null }> => {
  const { prepare, buffered, planned, ...rest } = raw as Record<string, unknown>;
  const staged = stagedParser(rest) as StagedClaudeSessionChunk;
  if (prepare === true) {
    if (ctx.historyPrefix && buffered instanceof Uint8Array && buffered.byteLength <= 32 * 1024) {
      return commitBuffered(ctx, { ...staged, objectKey: `tail:${crypto.randomUUID()}` }, buffered);
    }
    return { upload: ctx.historyPrefix ? `${ctx.historyPrefix}chunks/${crypto.randomUUID()}` : staged.objectKey,
      prefix: ctx.historyPrefix ?? null };
  }
  if (planned !== undefined && planned !== (ctx.historyPrefix ?? null)) {
    throw new RpcError("UNAVAILABLE", "Session storage moved. Retry the upload.");
  }
  if (!ctx.historyPrefix) return commitStagedChunk(ctx, staged);
  const result = commitBuffered(ctx, staged);
  // Only new-style v2 uploads have a fresh key per retry. A legacy key can
  // still be referenced by the original row even on replay.
  if (planned && !ctx.db.one(`SELECT 1 FROM claude_session_chunks WHERE thread_id=? AND session_id=? AND path=?
    AND generation=? AND offset=? AND object_key=?`, staged.threadId, staged.sessionId, staged.path, staged.generation,
    staged.offset, staged.objectKey)) result.retired.push(staged.objectKey);
  return result;
};
const commitBuffered = (ctx: OwnerContext, staged: StagedClaudeSessionChunk, buffered?: Uint8Array): CommitResult =>
  ctx.storage.transactionSync(() => {
    const result = commitStagedChunk(ctx, staged);
    if (buffered && ctx.db.one("SELECT 1 FROM claude_session_chunks WHERE object_key GLOB 'tail:*' AND object_key = ?", staged.objectKey)) {
      ctx.db.run('INSERT INTO session_tail (key, bytes, group_id) VALUES (?, ?, ?)', staged.objectKey,
        new Uint8Array(buffered).buffer, JSON.stringify([staged.sessionId, staged.path, staged.generation]));
    }
    if (ctx.historyPrefix) {
      for (const key of result.retired) {
        if (key.startsWith('tail:')) ctx.db.run('DELETE FROM session_tail WHERE key = ?', key);
        else ctx.db.run('INSERT OR IGNORE INTO session_retired(key) VALUES (?)', rangeKey.exec(key)?.[1] ?? key);
      }
    }
    return ctx.historyPrefix ? { head: result.head, retired: [] } : result;
  });

const tagSession = (
  ctx: OwnerContext,
  args: ClaudeSessionSyncTag,
): null => {
  assertTag(args);
  if (!ctx.historyPrefix) assertHistoryWrite(ctx, args.threadId, args.conversationId, args.deviceId, args.supersededBy !== undefined);
  assertLease(ctx.db, args);
  upsertSession(ctx, args);
  return null;
};

const supersedeSessions = (
  ctx: OwnerContext,
  args: ClaudeSessionCalls["claudeSessions.supersede"]["args"],
): null => {
  if (!isClaudeSessionId(args.sessionId)) {
    throw new RpcError("BAD_REQUEST", "sessionId must be well-formed.");
  }
  const superseded = ctx.db.one<{ count: number }>(
    "SELECT COUNT(*) AS count FROM claude_session_supersessions WHERE thread_id = ? AND session_id = ?",
    args.threadId,
    args.sessionId,
  );
  if ((superseded?.count ?? 0) > 0) return null;
  for (const older of new Set(args.supersedes)) {
    if (older === args.sessionId || !isClaudeSessionId(older)) continue;
    supersede(ctx, args.threadId, older, args.sessionId);
  }
  return null;
};

/** Every session this thread ever synced here, superseded ones too. */
export const sessionIds = (ctx: OwnerContext, args: { threadId: string }): string[] =>
  ctx.db
    .all<{ session_id: string }>(
      `SELECT session_id FROM claude_sessions WHERE thread_id = ?
       UNION SELECT session_id FROM claude_session_supersessions WHERE thread_id = ?`,
      args.threadId,
      args.threadId,
    )
    .map((row) => row.session_id);

export const latestSession = async (
  ctx: OwnerContext,
  args: { threadId: string; sessionId?: string; includeChunkUrls?: boolean },
): Promise<ClaudeSessionManifest | null> => {
  const session = ctx.db.one<SessionRow>(
    `SELECT thread_id, session_id, conversation_id, device_id, cli_version, engine,
            origin_cwd, journal_cursor, journal_seq, lease_epoch, updated_at
       FROM claude_sessions
      WHERE thread_id = ?${args.sessionId === undefined ? "" : " AND session_id = ?"}
        AND EXISTS (
          SELECT 1 FROM claude_session_files f
           WHERE f.thread_id = claude_sessions.thread_id
             AND f.session_id = claude_sessions.session_id
        )
      ORDER BY NOT EXISTS (
          SELECT 1 FROM claude_session_supersessions s
           WHERE s.thread_id = claude_sessions.thread_id
             AND s.session_id = claude_sessions.session_id
        ) DESC, updated_at DESC, session_id DESC
      LIMIT 1`,
    ...(args.sessionId === undefined ? [args.threadId] : [args.threadId, args.sessionId]),
  );
  if (!session) return null;
  const files = ctx.db.all<FileRow>(
    `SELECT path, generation, length, chain, chunk_count FROM claude_session_files
      WHERE thread_id = ? AND session_id = ?
      ORDER BY path`,
    session.thread_id,
    session.session_id,
  );
  const publicBase =
    args.includeChunkUrls === true
      ? (ctx.env.CLOUD_BUILDER_PUBLIC_URL ?? "").trim().replace(/\/+$/u, "")
      : "";
  const signingSecret =
    publicBase
      ? (() => {
          try {
            return builderServiceSecret(ctx.env);
          } catch {
            return "";
          }
        })()
      : "";
  const canSignUrls = Boolean(publicBase && signingSecret);
  if (canSignUrls && ctx.historyPrefix) {
    while (await packSessionTail(ctx)) { /* do not issue a URL for a buffered key */ }
  }
  const chunksByFileGen = new Map<string, ClaudeSessionChunkRef[]>();
  if (files.length > 0) {
    const rawChunks = ctx.db.all<{
      path: string;
      generation: number;
      chunk_index: number;
      offset: number;
      length: number;
      sha256: string;
      chain: string;
      object_key: string;
      encoding: string | null;
    }>(
      `SELECT path, generation, chunk_index, offset, length, sha256, chain, object_key, encoding FROM claude_session_chunks
        WHERE thread_id = ? AND session_id = ?
        ORDER BY path, generation, chunk_index`,
      session.thread_id,
      session.session_id,
    );
    const signedUrls = canSignUrls
      ? await Promise.all(
          rawChunks.map(async (chunk) => {
            const encoding: "gzip" | "identity" = chunk.encoding === "gzip" ? "gzip" : "identity";
            const token = await signClaudeSessionChunkToken({
              secret: signingSecret,
              ownerId: ctx.ownerId,
              objectKey: chunk.object_key,
              encoding,
              now: ctx.now,
            });
            return {
              url: `${publicBase}${CLAUDE_SESSION_CHUNK_PATH}?t=${encodeURIComponent(token)}`,
              encoding,
            };
          }),
        )
      : null;
    for (let i = 0; i < rawChunks.length; i += 1) {
      const chunk = rawChunks[i]!;
      const signed = signedUrls?.[i];
      const k = `${chunk.path}\u0000${chunk.generation}`;
      let list = chunksByFileGen.get(k);
      if (!list) {
        list = [];
        chunksByFileGen.set(k, list);
      }
      list.push({
        index: chunk.chunk_index,
        offset: chunk.offset,
        length: chunk.length,
        sha256: chunk.sha256,
        chain: chunk.chain,
        ...(signed ? { url: signed.url, encoding: signed.encoding } : {}),
      });
    }
  }
  return {
    threadId: session.thread_id,
    sessionId: session.session_id,
    conversationId: session.conversation_id,
    deviceId: session.device_id,
    cliVersion: session.cli_version,
    engine: session.engine === "claude_code_local_vanilla" ? "claude_code_local_vanilla" : "claude_code_local",
    originCwd: session.origin_cwd,
    ...(session.journal_cursor !== null ? { journalCursor: session.journal_cursor } : {}),
    ...(session.journal_seq !== null ? { journalSeq: session.journal_seq } : {}),
    ...(session.lease_epoch !== null && session.lease_epoch >= 0 ? { leaseEpoch: session.lease_epoch } : {}),
    updatedAt: session.updated_at,
    files: files.map((file) => {
      const chunks = chunksByFileGen.get(`${file.path}\u0000${file.generation}`) ?? [];
      const tail = chunks[chunks.length - 1];
      const resolved: FileRow = tail
        ? {
            path: file.path,
            generation: file.generation,
            length: tail.offset + tail.length,
            chain: tail.chain,
            chunk_count: tail.index + 1,
          }
        : file;
      return {
        ...headOf(resolved),
        chunks,
      };
    }),
  };
};

const readChunk = async (
  ctx: OwnerContext,
  args: ClaudeSessionCalls["claudeSessions.readChunk"]["args"],
): Promise<ClaudeSessionCalls["claudeSessions.readChunk"]["result"]> => {
  if (!isClaudeSessionId(args.sessionId) || !isClaudeSessionFilePath(args.sessionId, args.path)) {
    throw new RpcError("BAD_REQUEST", "path must be a file of this session.");
  }
  const chunk = ctx.db.one<ChunkRow>(
    `SELECT chunk_index, offset, length, sha256, chain, object_key, encoding FROM claude_session_chunks
      WHERE thread_id = ? AND session_id = ? AND path = ? AND generation = ? AND chunk_index = ?`,
    args.threadId,
    args.sessionId,
    args.path,
    args.generation,
    args.index,
  );
  if (!chunk) throw new RpcError("NOT_FOUND", "That part of the session isn't stored.");
  const tail = chunk.object_key.startsWith('tail:') ? ctx.db.one<{bytes: ArrayBuffer}>(
    'SELECT bytes FROM session_tail WHERE key = ?', chunk.object_key) : null;
  const storedBytes = tail?.bytes ?? await (await readSessionObject(bucketOf(ctx), chunk.object_key))?.arrayBuffer();
  if (!storedBytes) throw new RpcError('NOT_FOUND', 'That part of the session is missing.');
  const stored = new Uint8Array(storedBytes);
  const bytes =
    chunk.encoding === "gzip" ? await transform(stored, new DecompressionStream("gzip")) : stored;
  if ((await sha256BytesHex(bytes)) !== chunk.sha256) {
    throw new RpcError("INTERNAL", "A stored session part failed its integrity check.");
  }
  return { data: encodeBase64(bytes), sha256: chunk.sha256, offset: chunk.offset, chain: chunk.chain };
};

export const claudeSessionsDomain = {
  name: "claude-sessions",
  migrations: [
    CLAUDE_SESSIONS_MIGRATION,
    CLAUDE_SESSIONS_LEAN_MIGRATION,
    CLAUDE_SESSIONS_CHUNK_ENCODING_MIGRATION,
    CLAUDE_SESSIONS_SUPERSEDED_MIGRATION,
  ],
  calls: {
    "claudeSessions.append": {
      scope: "owner",
      maxBodyBytes: CLAUDE_SESSION_APPEND_MAX_BODY_BYTES,
      parse: appendParser,
      handler: appendChunk,
    },
    "claudeSessions.tag": {
      scope: "owner",
      parse: object(tagShape),
      handler: tagSession,
    },
    "claudeSessions.supersede": {
      scope: "owner",
      parse: object({
        threadId: threadIdArg,
        sessionId: sessionIdArg,
        supersedes: array(sessionIdArg, { max: CLAUDE_SESSION_SUPERSEDES_MAX }),
      }),
      handler: supersedeSessions,
    },
    "claudeSessions.latest": {
      scope: "owner",
      parse: object({ threadId: threadIdArg, sessionId: optional(sessionIdArg), includeChunkUrls: optional(boolean()) }),
      handler: latestSession,
    },
    "claudeSessions.readChunk": {
      scope: "owner",
      parse: object({
        threadId: threadIdArg,
        sessionId: sessionIdArg,
        path: string({ min: 1, max: 1_024 }),
        generation: number({ int: true, min: 1 }),
        index: number({ int: true, min: 0 }),
      }),
      handler: readChunk,
    },
  },
  internal: {
    "claudeSessions.commitStaged": commitPrepared,
    "claudeSessions.latestForRestore": (ctx: OwnerContext, raw: unknown) =>
      latestSession(ctx, object({ threadId: threadIdArg })(raw)),
    "claudeSessions.ids": (ctx: OwnerContext, raw: unknown) => sessionIds(ctx, object({ threadId: threadIdArg })(raw)),
    "claudeSessions.readChunkForRestore": async (ctx: OwnerContext, raw: unknown) =>
      await readChunk(
        ctx,
        object({
          threadId: threadIdArg,
          sessionId: sessionIdArg,
          path: string({ min: 1, max: 1_024 }),
          generation: number({ int: true, min: 1 }),
          index: number({ int: true, min: 0 }),
        })(raw),
      ),
  },
  // historyDomain owns the bounded account deletion for both generations.
} satisfies OwnerDomain;
