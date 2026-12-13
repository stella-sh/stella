import { hybridPublicKey, hybridSign, hybridSignatureSizes, hybridVerify } from "./pq-hybrid.js";

/**
 * Stella app release signatures: the publisher's hybrid signature over a published app-source
 * commit (a git note) or an app-bundle manifest (its "release" field). Byte contract shared with
 * every launcher (launcher/common).
 *
 * Key: ed25519+mldsa65 (pq-hybrid.ts). Signing key text "<keyId>:<base64 64-byte secret>",
 * public key text "<keyId>:<base64 public key>".
 *
 * Envelope (JSON): {"alg":"ed25519+mldsa65","keyId":"<id>","statement":"<base64url, no padding>",
 * "signature":"<base64, padded>"}; the signature covers the exact statement bytes under label
 * "stella-app-source-release-v1" or "stella-app-bundle-manifest-v1". A verifier takes every value
 * from the parsed statement, never by re-serialising.
 *
 * Statements (compact UTF-8 JSON, keys in this order):
 *   {"v":1,"kind":"stella-app-source","namespace","branch","commit","tree","source","release","issuedAt"}
 *   {"v":1,"kind":"stella-app-bundle","namespace","branch","commit","tree","source":{"issuedAt"},
 *    "platforms":{"<p>":{"sha256"[,"engine":{"version","sha256","member"|null}]}},"history":{"sha256"}|null,"issuedAt"}
 *   {"v":1,"kind":"stella-app-bundle-receipt","namespace","branch","commit","tree","platform","sha256","bytes",
 *    "engine":{"version","sha256","member"|null}|null,"issuedAt"}   (label "stella-app-bundle-receipt-v1")
 * Optional v1 top-level deltas (by platform on the bundle; one platform on a receipt) bind both
 * patch and unpacked target tar digests and sizes. Older readers ignore them and use the full archive.
 * A bundle's source.issuedAt is the issuedAt of its commit's app-source statement: one generation per
 * namespace and branch across both forms.
 *
 * The note on refs/notes/stella-release is one envelope or a JSON array of envelopes, one per branch;
 * a verifier uses the one whose statement names its branch (none = unsigned there, two or a malformed
 * element = invalid). The namespace an install verifies against is the path segment before the final
 * "<repo>.git" of its upstream remote.
 *
 * Per-install state, shared with the launchers, in <launcher root, else git common dir>:
 *   app-release-state   the shared record: "stella-app-release-state 1\n" then one
 *                       "<namespace> <branch> <keyId> <floor issuedAt>\n" per namespace+branch.
 *   app-release-floors  the high-water floors, the same lines under "stella-app-release-floors 1".
 *                       Only writers of this protocol touch it (#89's first writers never did), so a
 *                       floor it holds survives an older writer overwriting the record.
 * Readers take the higher floor per namespace+branch across both, without a lock. Any line in either, or
 * either unreadable or malformed = engaged. A reader whose floors lack a record line checkpoints the
 * record into them when the writers' OS lock is free at that moment (best effort).
 * Writers (launcher/common/app_release.c and the desktop's release-signature.ts):
 *   1. the OS lock on app-release-state.flock (flock; on Windows the file opened with no sharing), which
 *      the OS drops with its holder and nobody ever breaks; then the directory app-release-state.lock
 *      (mkdir) that #89's first writers honour, moved aside when older than 60 s. One 10 s monotonic
 *      deadline covers both; past it the release is refused.
 *   2. read both; a floor above the release's issuedAt refuses it; raise its namespace+branch.
 *   3. app-release-floors := merge(what it holds now, the raised lines), durably.
 *   4. app-release-state: a durable temp file (exclusive create, fsync; F_FULLFSYNC on macOS when the
 *      volume takes it), the record read again (a floor above issuedAt refuses; a new or higher line is
 *      merged in and the round starts over), renamed over the record (Windows: MoveFileEx write-through),
 *      the directory fsynced, then read back: a floor above issuedAt refuses, anything newer is merged in
 *      and written again, at most 4 rounds. Success only once the read-back holds every raised line.
 *   5. remove the directory, drop the OS lock.
 */

export const APP_RELEASE_ALG = "ed25519+mldsa65" as const;
export const APP_RELEASE_NOTES_REF = "refs/notes/stella-release";
export const APP_RELEASE_STATE_FILE = "app-release-state";
export const APP_RELEASE_STATE_HEADER = "stella-app-release-state 1";
export const APP_RELEASE_FLOORS_FILE = "app-release-floors";
export const APP_RELEASE_FLOORS_HEADER = "stella-app-release-floors 1";
/** Appended to the record's path: the file writers hold the OS lock on. */
export const APP_RELEASE_STATE_KERNEL_LOCK_SUFFIX = ".flock";

export type AppReleaseKind = "stella-app-source" | "stella-app-bundle" | "stella-app-bundle-receipt";

export const APP_RELEASE_LABELS: Readonly<Record<AppReleaseKind, string>> = {
  "stella-app-source": "stella-app-source-release-v1",
  "stella-app-bundle": "stella-app-bundle-manifest-v1",
  "stella-app-bundle-receipt": "stella-app-bundle-receipt-v1",
};

/** A pinned key; one with a namespace is trusted only for that namespace. */
export type AppReleasePublicKey = Readonly<{ keyId: string; publicKey: string; namespace?: string }>;

export const appReleaseKeysFor = (keys: readonly AppReleasePublicKey[], namespace: string): AppReleasePublicKey[] =>
  keys.filter((key) => key.namespace === undefined || key.namespace === namespace);

export type AppReleaseSigningKey = Readonly<{ keyId: string; secretKey: Uint8Array }>;

export type AppReleaseEnvelope = {
  alg: typeof APP_RELEASE_ALG;
  keyId: string;
  statement: string;
  signature: string;
};

export type AppSourceReleaseStatement = {
  v: 1;
  kind: "stella-app-source";
  namespace: string;
  branch: string;
  commit: string;
  tree: string;
  source: string | null;
  release: number | null;
  issuedAt: number;
};

export type AppReleaseEngine = { version: string; sha256: string; member: string | null };

/** Optional top-level extension: older v1 readers reject unknown fields inside a platform or engine. */
export type ReleaseDelta = { sha256: string; bytes: number; tarSha256: string; tarBytes: number };
export type PlatformDeltas = { from: string; app: ReleaseDelta; engine?: ReleaseDelta & { baseVersion: string; zipBytes: number } };

export type AppBundleReleaseStatement = {
  v: 1;
  kind: "stella-app-bundle";
  namespace: string;
  branch: string;
  commit: string;
  tree: string;
  source: { issuedAt: number };
  platforms: Record<string, { sha256: string; engine?: AppReleaseEngine }>;
  history: { sha256: string } | null;
  deltas?: Record<string, PlatformDeltas>;
  issuedAt: number;
};

export type AppBundleReceiptStatement = {
  v: 1;
  kind: "stella-app-bundle-receipt";
  namespace: string;
  branch: string;
  commit: string;
  tree: string;
  platform: string;
  sha256: string;
  bytes: number;
  engine: AppReleaseEngine | null;
  deltas?: PlatformDeltas;
  issuedAt: number;
};

export type AppReleaseStatement = AppSourceReleaseStatement | AppBundleReleaseStatement | AppBundleReceiptStatement;

type StatementOf<K extends AppReleaseKind> = Extract<AppReleaseStatement, { kind: K }>;

const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const BRANCH = /^[a-z][a-z0-9-]*$/;
const PLATFORM = /^[a-z0-9]+-[a-z0-9]+$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const NAMESPACE = /^[A-Za-z0-9._-]{1,64}$/;
const ENGINE_VERSION = /^[A-Za-z0-9._+-]{1,128}$/;
const MEMBER = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+){0,7}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const fromBase64 = (text: string): Uint8Array | null => {
  if (!BASE64.test(text)) return null;
  try {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return toBase64(out) === text ? out : null;
  } catch {
    return null;
  }
};

const toBase64Url = (bytes: Uint8Array): string =>
  toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const fromBase64Url = (text: string): Uint8Array | null => {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const bytes = fromBase64(padded);
  return bytes && toBase64Url(bytes) === text ? bytes : null;
};

const positiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isTimestamp = positiveInteger;

const requireField = (ok: boolean, what: string) => {
  if (!ok) throw new Error(`A release statement needs ${what}.`);
};

export const appSourceReleaseStatement = (fields: Omit<AppSourceReleaseStatement, "v" | "kind">): string => {
  requireField(typeof fields.namespace === "string" && NAMESPACE.test(fields.namespace), "a namespace");
  requireField(BRANCH.test(fields.branch), "a branch");
  requireField(SHA1.test(fields.commit) && SHA1.test(fields.tree), "a commit and tree sha");
  requireField(fields.source === null || SHA1.test(fields.source), "a source sha or null");
  requireField(fields.release === null || (Number.isSafeInteger(fields.release) && fields.release >= 0), "a release number or null");
  requireField(isTimestamp(fields.issuedAt), "issuedAt");
  const statement: AppSourceReleaseStatement = {
    v: 1,
    kind: "stella-app-source",
    namespace: fields.namespace,
    branch: fields.branch,
    commit: fields.commit,
    tree: fields.tree,
    source: fields.source,
    release: fields.release,
    issuedAt: fields.issuedAt,
  };
  return JSON.stringify(statement);
};

const engineOf = (engine: unknown, what: string): AppReleaseEngine => {
  const value = engine as Partial<AppReleaseEngine> | null;
  requireField(
    Boolean(value) &&
      typeof value!.version === "string" &&
      ENGINE_VERSION.test(value!.version) &&
      typeof value!.sha256 === "string" &&
      SHA256.test(value!.sha256) &&
      (value!.member === null || value!.member === undefined || (typeof value!.member === "string" && MEMBER.test(value!.member))),
    `a well-formed engine for ${what}`,
  );
  return { version: value!.version!, sha256: value!.sha256!, member: value!.member ?? null };
};

const isDelta = (value: ReleaseDelta) =>
  value && typeof value.sha256 === "string" && SHA256.test(value.sha256) && typeof value.tarSha256 === "string" &&
  SHA256.test(value.tarSha256) && positiveInteger(value.bytes) && positiveInteger(value.tarBytes);

const isPlatformDeltas = (value: PlatformDeltas) =>
  value && typeof value.from === "string" && SHA1.test(value.from) && isDelta(value.app) &&
  (value.engine === undefined || (isDelta(value.engine) && /^[a-f0-9]{12}$/.test(value.engine.baseVersion) && positiveInteger(value.engine.zipBytes)));

export const appBundleReleaseStatement = (fields: Omit<AppBundleReleaseStatement, "v" | "kind">): string => {
  requireField(typeof fields.namespace === "string" && NAMESPACE.test(fields.namespace), "a namespace");
  requireField(BRANCH.test(fields.branch), "a branch");
  requireField(SHA1.test(fields.commit) && SHA1.test(fields.tree), "a commit and tree sha");
  requireField(Boolean(fields.source) && isTimestamp(fields.source.issuedAt), "its source statement's issuedAt");
  const platforms: AppBundleReleaseStatement["platforms"] = {};
  for (const [platform, entry] of Object.entries(fields.platforms)) {
    requireField(PLATFORM.test(platform) && SHA256.test(entry.sha256), `a sha256 for ${platform}`);
    platforms[platform] = entry.engine ? { sha256: entry.sha256, engine: engineOf(entry.engine, platform) } : { sha256: entry.sha256 };
  }
  requireField(Object.keys(platforms).length > 0, "at least one platform");
  requireField(fields.history === null || SHA256.test(fields.history.sha256), "a history sha256 or null");
  requireField(isTimestamp(fields.issuedAt), "issuedAt");
  if (fields.deltas) {
    for (const [key, value] of Object.entries(fields.deltas)) requireField(Boolean(platforms[key]) && isPlatformDeltas(value), "valid release deltas");
  }
  const statement: AppBundleReleaseStatement = {
    v: 1,
    kind: "stella-app-bundle",
    namespace: fields.namespace,
    branch: fields.branch,
    commit: fields.commit,
    tree: fields.tree,
    source: { issuedAt: fields.source.issuedAt },
    platforms,
    ...(fields.deltas ? { deltas: fields.deltas } : {}),
    history: fields.history === null ? null : { sha256: fields.history.sha256 },
    issuedAt: fields.issuedAt,
  };
  return JSON.stringify(statement);
};

export const appBundleReceiptStatement = (fields: Omit<AppBundleReceiptStatement, "v" | "kind">): string => {
  requireField(typeof fields.namespace === "string" && NAMESPACE.test(fields.namespace), "a namespace");
  requireField(BRANCH.test(fields.branch), "a branch");
  requireField(SHA1.test(fields.commit) && SHA1.test(fields.tree), "a commit and tree sha");
  requireField(PLATFORM.test(fields.platform), "a platform");
  requireField(SHA256.test(fields.sha256) && Number.isSafeInteger(fields.bytes) && fields.bytes > 0, "the archive's sha256 and size");
  requireField(isTimestamp(fields.issuedAt), "issuedAt");
  if (fields.deltas) requireField(isPlatformDeltas(fields.deltas), "valid receipt deltas");
  const statement: AppBundleReceiptStatement = {
    v: 1,
    kind: "stella-app-bundle-receipt",
    namespace: fields.namespace,
    branch: fields.branch,
    commit: fields.commit,
    tree: fields.tree,
    platform: fields.platform,
    sha256: fields.sha256,
    bytes: fields.bytes,
    ...(fields.deltas ? { deltas: fields.deltas } : {}),
    engine: fields.engine ? engineOf(fields.engine, fields.platform) : null,
    issuedAt: fields.issuedAt,
  };
  return JSON.stringify(statement);
};
export const parseAppReleaseSigningKey = (text: string): AppReleaseSigningKey => {
  const trimmed = text.trim();
  const at = trimmed.indexOf(":");
  const keyId = trimmed.slice(0, at);
  const secretKey = at > 0 ? fromBase64(trimmed.slice(at + 1)) : null;
  if (!KEY_ID.test(keyId) || !secretKey || secretKey.length !== hybridSignatureSizes(APP_RELEASE_ALG).secretKey) {
    throw new Error("An app release signing key is <keyId>:<base64 64-byte ed25519+mldsa65 secret>.");
  }
  return { keyId, secretKey };
};

export const parseAppReleasePublicKey = (text: string): AppReleasePublicKey => {
  const trimmed = text.trim();
  const at = trimmed.indexOf(":");
  const keyId = trimmed.slice(0, at);
  const publicKey = at > 0 ? trimmed.slice(at + 1) : "";
  const bytes = fromBase64(publicKey);
  if (!KEY_ID.test(keyId) || !bytes || bytes.length !== hybridSignatureSizes(APP_RELEASE_ALG).publicKey) {
    throw new Error("An app release public key is <keyId>:<base64 ed25519+mldsa65 public key>.");
  }
  return { keyId, publicKey };
};

export const appReleasePublicKeyOf = (key: AppReleaseSigningKey): AppReleasePublicKey => ({
  keyId: key.keyId,
  publicKey: toBase64(hybridPublicKey(APP_RELEASE_ALG, key.secretKey)),
});

export const formatAppReleaseKey = (key: AppReleasePublicKey): string => `${key.keyId}:${key.publicKey}`;

export const formatAppReleaseSigningKey = (key: AppReleaseSigningKey): string =>
  `${key.keyId}:${toBase64(key.secretKey)}`;

export const signAppRelease = (kind: AppReleaseKind, statement: string, key: AppReleaseSigningKey): AppReleaseEnvelope => {
  const parsed = JSON.parse(statement) as { kind?: unknown };
  if (parsed.kind !== kind) throw new Error(`The statement is not a ${kind} statement.`);
  const bytes = encoder.encode(statement);
  const signature = hybridSign(APP_RELEASE_ALG, key.secretKey, APP_RELEASE_LABELS[kind], bytes);
  return { alg: APP_RELEASE_ALG, keyId: key.keyId, statement: toBase64Url(bytes), signature: toBase64(signature) };
};

export type AppReleaseOpened<K extends AppReleaseKind> =
  | { ok: true; keyId: string; statement: StatementOf<K> }
  | { ok: false; reason: "malformed" | "unknown-key" | "bad-signature" | "bad-statement" };

const isSourceStatement = (value: Record<string, unknown>): boolean =>
  (value.source === null || (typeof value.source === "string" && SHA1.test(value.source))) &&
  (value.release === null || (typeof value.release === "number" && Number.isSafeInteger(value.release)));

const isEngine = (value: unknown): boolean => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const engine = value as Record<string, unknown>;
  return (
    Object.keys(engine).every((key) => key === "version" || key === "sha256" || key === "member") &&
    typeof engine.version === "string" &&
    ENGINE_VERSION.test(engine.version) &&
    typeof engine.sha256 === "string" &&
    SHA256.test(engine.sha256) &&
    (engine.member === null || (typeof engine.member === "string" && MEMBER.test(engine.member)))
  );
};

const isBundleStatement = (value: Record<string, unknown>): boolean => {
  const source = value.source as Record<string, unknown> | null;
  if (!source || typeof source !== "object" || Array.isArray(source) || !isTimestamp(source.issuedAt)) return false;
  const platforms = value.platforms;
  if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) return false;
  for (const [platform, entry] of Object.entries(platforms as Record<string, unknown>)) {
    if (!PLATFORM.test(platform) || !entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const fields = entry as Record<string, unknown>;
    if (typeof fields.sha256 !== "string" || !SHA256.test(fields.sha256)) return false;
    if ("engine" in fields && !isEngine(fields.engine)) return false;
    if (Object.keys(fields).some((key) => key !== "sha256" && key !== "engine")) return false;
  }
  if (Object.keys(platforms).length === 0) return false;
  if (value.deltas !== undefined) {
    if (!value.deltas || typeof value.deltas !== "object" || Array.isArray(value.deltas)) return false;
    for (const [key, delta] of Object.entries(value.deltas as Record<string, PlatformDeltas>)) {
      if (!Object.hasOwn(platforms, key) || !isPlatformDeltas(delta)) return false;
    }
  }
  const history = value.history;
  if (history === null) return true;
  return Boolean(
    history && typeof history === "object" && typeof (history as { sha256?: unknown }).sha256 === "string" &&
      SHA256.test((history as { sha256: string }).sha256),
  );
};

const isReceiptStatement = (value: Record<string, unknown>): boolean =>
  typeof value.platform === "string" &&
  PLATFORM.test(value.platform) &&
  typeof value.sha256 === "string" &&
  SHA256.test(value.sha256) &&
  typeof value.bytes === "number" &&
  Number.isSafeInteger(value.bytes) &&
  value.bytes > 0 &&
  (value.deltas === undefined || isPlatformDeltas(value.deltas as PlatformDeltas)) &&
  (value.engine === null || isEngine(value.engine));
export const openAppRelease = <K extends AppReleaseKind>(
  kind: K,
  envelope: unknown,
  keys: readonly AppReleasePublicKey[],
): AppReleaseOpened<K> => {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return { ok: false, reason: "malformed" };
  const { alg, keyId, statement, signature } = envelope as Record<string, unknown>;
  if (alg !== APP_RELEASE_ALG || typeof keyId !== "string" || typeof statement !== "string" || typeof signature !== "string") {
    return { ok: false, reason: "malformed" };
  }
  const statementBytes = fromBase64Url(statement);
  const signatureBytes = fromBase64(signature);
  if (!statementBytes || !signatureBytes) return { ok: false, reason: "malformed" };
  const key = keys.find((candidate) => candidate.keyId === keyId);
  const publicKey = key ? fromBase64(key.publicKey) : null;
  if (!publicKey) return { ok: false, reason: "unknown-key" };
  if (!hybridVerify(APP_RELEASE_ALG, publicKey, APP_RELEASE_LABELS[kind], statementBytes, signatureBytes)) {
    return { ok: false, reason: "bad-signature" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(statementBytes));
  } catch {
    return { ok: false, reason: "bad-statement" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "bad-statement" };
  const value = parsed as Record<string, unknown>;
  const common =
    value.v === 1 &&
    value.kind === kind &&
    typeof value.namespace === "string" &&
    typeof value.branch === "string" &&
    typeof value.commit === "string" &&
    SHA1.test(value.commit) &&
    typeof value.tree === "string" &&
    SHA1.test(value.tree) &&
    isTimestamp(value.issuedAt);
  const shaped =
    common &&
    NAMESPACE.test(value.namespace as string) &&
    BRANCH.test(value.branch as string) &&
    (kind === "stella-app-source"
      ? isSourceStatement(value)
      : kind === "stella-app-bundle"
        ? isBundleStatement(value)
        : isReceiptStatement(value));
  if (!shaped) return { ok: false, reason: "bad-statement" };
  return { ok: true, keyId, statement: value as StatementOf<K> };
};

const peekStatement = (envelope: unknown): Record<string, unknown> | null => {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
  const { alg, keyId, statement, signature } = envelope as Record<string, unknown>;
  if (alg !== APP_RELEASE_ALG || typeof keyId !== "string" || typeof statement !== "string" || typeof signature !== "string") return null;
  const bytes = fromBase64Url(statement);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(decoder.decode(bytes)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const MAX_NOTE_ENVELOPES = 16;

const noteEnvelopes = (text: string): unknown[] | string => {
  if (!text.trim()) return "empty note";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "note is not JSON";
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (list.length === 0 || list.length > MAX_NOTE_ENVELOPES) return "note holds no envelope or too many";
  return list;
};

export type AppSourceNoteChoice =
  | { state: "none" }
  | { state: "one"; envelope: unknown }
  | { state: "invalid"; reason: string };

/** The envelope of a refs/notes/stella-release note that signs <branch>. */
export const appSourceNoteFor = (text: string, branch: string): AppSourceNoteChoice => {
  const list = noteEnvelopes(text);
  if (typeof list === "string") return { state: "invalid", reason: list };
  const matches: unknown[] = [];
  for (const envelope of list) {
    const statement = peekStatement(envelope);
    if (!statement || typeof statement.branch !== "string") return { state: "invalid", reason: "malformed envelope" };
    if (statement.branch === branch) matches.push(envelope);
  }
  if (matches.length > 1) return { state: "invalid", reason: `two envelopes for ${branch}` };
  return matches.length === 1 ? { state: "one", envelope: matches[0] } : { state: "none" };
};

/** The note text with <branch>'s envelope replaced by <envelope>; other branches' well-formed envelopes stay. */
export const withAppSourceEnvelope = (existing: string | null, envelope: AppReleaseEnvelope, branch: string): string => {
  const list = existing === null ? [] : noteEnvelopes(existing);
  const kept = (typeof list === "string" ? [] : list).filter((other) => {
    const statement = peekStatement(other);
    return statement !== null && typeof statement.branch === "string" && statement.branch !== branch;
  });
  const all = [...kept, envelope];
  return JSON.stringify(all.length === 1 ? all[0] : all);
};

/** The namespace of an app-source upstream remote: the path segment before its final "<repo>.git". */
export const appSourceNamespaceOf = (remote: string): string | null => {
  const bare = remote.trim().replace(/[?#].*$/, "").replace(/[\\/]+$/, "");
  const match = /([^/\\]+)[/\\][^/\\]+\.git$/.exec(bare);
  return match && NAMESPACE.test(match[1]!) ? match[1]! : null;
};