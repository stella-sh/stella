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
 *   {"v":1,"kind":"stella-app-bundle","namespace","branch","commit","tree","platforms":{"<p>":{"sha256"}},
 *    "history":{"sha256"}|null,"issuedAt"}
 *
 * App-source envelopes are the note text on refs/notes/stella-release. Per-install ratchet:
 * <git common dir>/app-release-hybrid ("ed25519+mldsa65 <keyId>\n"; present or unreadable =
 * engaged). Rollback guard: <git common dir>/app-release-last, lines "<kind> <branch> <issuedAt>".
 */

export const APP_RELEASE_ALG = "ed25519+mldsa65" as const;
export const APP_RELEASE_NOTES_REF = "refs/notes/stella-release";
export const APP_RELEASE_RATCHET_FILE = "app-release-hybrid";
export const APP_RELEASE_LAST_FILE = "app-release-last";

export type AppReleaseKind = "stella-app-source" | "stella-app-bundle";

export const APP_RELEASE_LABELS: Readonly<Record<AppReleaseKind, string>> = {
  "stella-app-source": "stella-app-source-release-v1",
  "stella-app-bundle": "stella-app-bundle-manifest-v1",
};

export type AppReleasePublicKey = Readonly<{ keyId: string; publicKey: string }>;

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

export type AppBundleReleaseStatement = {
  v: 1;
  kind: "stella-app-bundle";
  namespace: string;
  branch: string;
  commit: string;
  tree: string;
  platforms: Record<string, { sha256: string }>;
  history: { sha256: string } | null;
  issuedAt: number;
};

export type AppReleaseStatement = AppSourceReleaseStatement | AppBundleReleaseStatement;

type StatementOf<K extends AppReleaseKind> = Extract<AppReleaseStatement, { kind: K }>;

const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const BRANCH = /^[a-z][a-z0-9-]*$/;
const PLATFORM = /^[a-z0-9]+-[a-z0-9]+$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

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

const isTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const requireField = (ok: boolean, what: string) => {
  if (!ok) throw new Error(`A release statement needs ${what}.`);
};

export const appSourceReleaseStatement = (fields: Omit<AppSourceReleaseStatement, "v" | "kind">): string => {
  requireField(typeof fields.namespace === "string" && fields.namespace.length > 0, "a namespace");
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

export const appBundleReleaseStatement = (fields: Omit<AppBundleReleaseStatement, "v" | "kind">): string => {
  requireField(typeof fields.namespace === "string" && fields.namespace.length > 0, "a namespace");
  requireField(BRANCH.test(fields.branch), "a branch");
  requireField(SHA1.test(fields.commit) && SHA1.test(fields.tree), "a commit and tree sha");
  const platforms: Record<string, { sha256: string }> = {};
  for (const [platform, entry] of Object.entries(fields.platforms)) {
    requireField(PLATFORM.test(platform) && SHA256.test(entry.sha256), `a sha256 for ${platform}`);
    platforms[platform] = { sha256: entry.sha256 };
  }
  requireField(Object.keys(platforms).length > 0, "at least one platform");
  requireField(fields.history === null || SHA256.test(fields.history.sha256), "a history sha256 or null");
  requireField(isTimestamp(fields.issuedAt), "issuedAt");
  const statement: AppBundleReleaseStatement = {
    v: 1,
    kind: "stella-app-bundle",
    namespace: fields.namespace,
    branch: fields.branch,
    commit: fields.commit,
    tree: fields.tree,
    platforms,
    history: fields.history === null ? null : { sha256: fields.history.sha256 },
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

const isBundleStatement = (value: Record<string, unknown>): boolean => {
  const platforms = value.platforms;
  if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) return false;
  for (const entry of Object.values(platforms as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || typeof (entry as { sha256?: unknown }).sha256 !== "string") return false;
    if (!SHA256.test((entry as { sha256: string }).sha256)) return false;
  }
  const history = value.history;
  if (history === null) return true;
  return Boolean(
    history && typeof history === "object" && typeof (history as { sha256?: unknown }).sha256 === "string" &&
      SHA256.test((history as { sha256: string }).sha256),
  );
};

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
  const shaped = common && (kind === "stella-app-source" ? isSourceStatement(value) : isBundleStatement(value));
  if (!shaped) return { ok: false, reason: "bad-statement" };
  return { ok: true, keyId, statement: value as StatementOf<K> };
};

export const parseAppReleaseNote = (text: string): unknown => {
  try {
    return JSON.parse(text.trim());
  } catch {
    return null;
  }
};