// What lets a cloud task's code keeper (in its container) wake that task when background work it started ends, after
// the turn that started it is over: one task, one container, signed by the builder and valid past the longest hold.

const TOKEN_PREFIX = "cw1";
const TOKEN_DOMAIN = "stella.code-wake.v1";
/** Background work holds a container at most this long (`BACKGROUND_HOLD_MAX_MS`); its last wake must still get in. */
export const CODE_WAKE_CAPABILITY_TTL_MS = 7 * 60 * 60_000;

export type CodeWakeClaims = {
  v: 1;
  /** owner id */
  o: string;
  /** owner generation */
  g: string;
  /** thread id */
  t: string;
  /** sandbox id */
  s: string;
  /** expiry (ms) */
  e: number;
  n: string;
};

const base64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
};

const decodeBase64Url = (value: string): Uint8Array | null => {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  try {
    const binary = atob(
      value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "="),
    );
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
};

const hmacKey = async (secret: string, usage: "sign" | "verify"): Promise<CryptoKey> => {
  const bytes = new TextEncoder().encode(secret);
  if (bytes.byteLength < 32 || bytes.byteLength > 4_096) throw new Error("Code wake secret is invalid.");
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, [usage]);
};

const signingInput = (payload: string): Uint8Array => new TextEncoder().encode(`${TOKEN_DOMAIN}.${payload}`);

const field = (value: unknown, max = 256): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

export const issueCodeWakeCapability = async (args: {
  secret: string;
  ownerId: string;
  ownerGeneration: string;
  threadId: string;
  sandboxId: string;
  now: number;
}): Promise<string> => {
  if (![args.ownerId, args.ownerGeneration, args.threadId, args.sandboxId].every((value) => field(value))) {
    throw new Error("Code wake identity is invalid.");
  }
  const claims: CodeWakeClaims = {
    v: 1,
    o: args.ownerId,
    g: args.ownerGeneration,
    t: args.threadId,
    s: args.sandboxId,
    e: args.now + CODE_WAKE_CAPABILITY_TTL_MS,
    n: base64Url(crypto.getRandomValues(new Uint8Array(12))),
  };
  const payload = base64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(args.secret, "sign"), signingInput(payload));
  return `${TOKEN_PREFIX}.${payload}.${base64Url(new Uint8Array(signature))}`;
};

export const verifyCodeWakeCapability = async (args: {
  secrets: readonly string[];
  capability: string;
  now: number;
}): Promise<CodeWakeClaims | null> => {
  const [prefix, payload, signature, extra] = args.capability.split(".");
  if (prefix !== TOKEN_PREFIX || !payload || !signature || extra !== undefined) return null;
  const payloadBytes = decodeBase64Url(payload);
  const signatureBytes = decodeBase64Url(signature);
  if (!payloadBytes || !signatureBytes || signatureBytes.byteLength !== 32) return null;
  let verified = false;
  for (const secret of args.secrets) {
    if (await crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), signatureBytes, signingInput(payload))) {
      verified = true;
      break;
    }
  }
  if (!verified) return null;
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payloadBytes)) as Record<string, unknown>;
    if (
      Object.keys(value).sort().join(",") !== "e,g,n,o,s,t,v" ||
      value.v !== 1 ||
      !field(value.o) ||
      !field(value.g) ||
      !field(value.t) ||
      !field(value.s) ||
      !field(value.n, 64) ||
      !Number.isSafeInteger(value.e) ||
      Number(value.e) <= args.now
    ) {
      return null;
    }
    return value as CodeWakeClaims;
  } catch {
    return null;
  }
};
