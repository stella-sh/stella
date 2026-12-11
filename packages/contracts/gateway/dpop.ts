import { sha256 } from "@noble/hashes/sha2.js";
import {
  hybridClassicalPublicKey,
  hybridSign,
  hybridSignatureSizes,
  hybridVerify,
} from "../pq-hybrid.js";

/**
 * Device key proofs. A device's identity is its classical key (Ed25519, or P-256 for "es256"):
 * `deviceKeyHash` = base64url(SHA-256(classical raw public key)) is what capabilities (`dpk`),
 * trials and the computer registry are keyed by. A device that also holds an ML-DSA-44 key proves
 * with the hybrid algorithm, its classical half being that same key:
 *   "ed25519" -> "ed25519+mldsa44", "es256" -> "p256+mldsa44"
 * Hybrid public key  = classical raw || ML-DSA-44 public (pq-hybrid encoding).
 * Hybrid signature   = hybridSign(alg, secret, <label>, utf8(<input>) || 0x00 || SHA-256(hybrid public key))
 * where <label> is the input's purpose: its text before the first "\n" or NUL, one of
 * DEVICE_PROOF_PURPOSES. Committing to the hybrid public key makes the classical half (the
 * device's existing key) the attestation that binds the ML-DSA key to the device.
 * `devicePqKeyHash` = base64url(SHA-256(hybrid public key)), carried by capabilities as `dpq`.
 * Once a server has seen a device prove with a hybrid key it pins that key and refuses
 * classical-only proofs for the device from then on.
 */

export type ClassicalDpopAlgorithm = "ed25519" | "es256";
export type HybridDpopAlgorithm = "ed25519+mldsa44" | "p256+mldsa44";
export type DpopAlgorithm = ClassicalDpopAlgorithm | HybridDpopAlgorithm;

export const HYBRID_DPOP_ALGORITHM_OF: Readonly<Record<ClassicalDpopAlgorithm, HybridDpopAlgorithm>> = {
  ed25519: "ed25519+mldsa44",
  es256: "p256+mldsa44",
};

const CLASSICAL_OF: Readonly<Record<HybridDpopAlgorithm, ClassicalDpopAlgorithm>> = {
  "ed25519+mldsa44": "ed25519",
  "p256+mldsa44": "es256",
};

export const DPOP_ALGORITHMS: readonly DpopAlgorithm[] = ["ed25519+mldsa44", "p256+mldsa44", "ed25519", "es256"];

export const GATEWAY_DPOP_HEADER = "x-stella-dpop" as const;
export const GATEWAY_DPOP_KEY_HEADER = "x-stella-dpop-key" as const;
export const GATEWAY_DPOP_TS_HEADER = "x-stella-dpop-ts" as const;
export const GATEWAY_DPOP_ALG_HEADER = "x-stella-dpop-alg" as const;
/** Sent by servers that verify hybrid device proofs: the algorithms they accept. */
export const DEVICE_PROOF_ALGS_HEADER = "x-stella-device-proof-algs" as const;
export const DEVICE_PROOF_ALGS_VALUE = DPOP_ALGORITHMS.join(",");

export const GATEWAY_DPOP_MAX_SKEW_MS = 5 * 60_000;

export const DEVICE_PROOF_MAX_PUBLIC_KEY_CHARS = 2_048;
export const DEVICE_PROOF_MAX_SIGNATURE_CHARS = 4_096;

export type GatewayDeviceKeyProof = {
  alg: DpopAlgorithm;
  publicKey: string;
  signature: string;
  timestamp: number;
};

export const isClassicalDpopAlgorithm = (value: unknown): value is ClassicalDpopAlgorithm =>
  value === "ed25519" || value === "es256";

export const isHybridDpopAlgorithm = (value: unknown): value is HybridDpopAlgorithm =>
  value === "ed25519+mldsa44" || value === "p256+mldsa44";

export const isDpopAlgorithm = (value: unknown): value is DpopAlgorithm =>
  isClassicalDpopAlgorithm(value) || isHybridDpopAlgorithm(value);

export const serverAcceptsHybridDeviceProofs = (headers: Headers): boolean =>
  (headers.get(DEVICE_PROOF_ALGS_HEADER) ?? "")
    .split(",")
    .some((alg) => isHybridDpopAlgorithm(alg.trim()));

export const deviceExchangeSigningInput = (args: {
  ownerId: string;
  gatewayOrigin: string;
  timestamp: number;
}): string =>
  ["stella-device-exchange", args.ownerId, args.gatewayOrigin, String(args.timestamp)].join(
    "\n",
  );

export const dpopSigningInput = (args: {
  method: string;
  pathname: string;
  jti: string;
  requestId: string;
  timestamp: number;
}): string =>
  [
    "stella-dpop",
    args.method.toUpperCase(),
    args.pathname,
    args.jti,
    args.requestId,
    String(args.timestamp),
  ].join("\n");

export const base64UrlEncode = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const base64UrlDecode = (value: string): Uint8Array<ArrayBuffer> => {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

const textBytes = (value: string): Uint8Array<ArrayBuffer> => {
  const encoded = new TextEncoder().encode(value);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
};

const ED25519_RAW_LENGTH = 32;
const P256_RAW_LENGTH = 65;

export const classicalDpopAlgorithmOf = (alg: DpopAlgorithm): ClassicalDpopAlgorithm =>
  isHybridDpopAlgorithm(alg) ? CLASSICAL_OF[alg] : alg;

export const expectedRawPublicKeyLength = (alg: DpopAlgorithm): number => {
  if (isHybridDpopAlgorithm(alg)) return hybridSignatureSizes(alg).publicKey;
  return alg === "ed25519" ? ED25519_RAW_LENGTH : P256_RAW_LENGTH;
};

export const classicalDevicePublicKey = (alg: DpopAlgorithm, rawPublicKey: Uint8Array): Uint8Array =>
  isHybridDpopAlgorithm(alg) ? hybridClassicalPublicKey(alg, rawPublicKey) : rawPublicKey;

export const deviceKeyHash = async (rawPublicKey: Uint8Array): Promise<string> => {
  const copy = new Uint8Array(new ArrayBuffer(rawPublicKey.byteLength));
  copy.set(rawPublicKey);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return base64UrlEncode(new Uint8Array(digest));
};

export const devicePqKeyHash = (hybridPublicKey: Uint8Array): string =>
  base64UrlEncode(sha256(hybridPublicKey));

export const DEVICE_PROOF_PURPOSES = [
  "stella-dpop",
  "stella-device-exchange",
  "stella-device-key-probe",
  "stella-device-presence",
  "stella-device-request-proof-v1",
] as const;

export type DeviceProofPurpose = (typeof DEVICE_PROOF_PURPOSES)[number];

export const deviceProofPurpose = (input: string): DeviceProofPurpose | null => {
  const end = input.search(/[\n\0]/u);
  const purpose = end < 0 ? input : input.slice(0, end);
  return (DEVICE_PROOF_PURPOSES as readonly string[]).includes(purpose)
    ? (purpose as DeviceProofPurpose)
    : null;
};

export const hybridDeviceProofMessage = (input: string, hybridPublicKey: Uint8Array): Uint8Array => {
  const text = textBytes(input);
  const out = new Uint8Array(text.length + 1 + 32);
  out.set(text, 0);
  out[text.length] = 0;
  out.set(sha256(hybridPublicKey), text.length + 1);
  return out;
};

export const signHybridDeviceInput = (args: {
  alg: HybridDpopAlgorithm;
  secretKey: Uint8Array;
  publicKey: Uint8Array;
  input: string;
}): string => {
  const purpose = deviceProofPurpose(args.input);
  if (!purpose) throw new Error("Device signing input has no known proof purpose.");
  return base64UrlEncode(
    hybridSign(args.alg, args.secretKey, purpose, hybridDeviceProofMessage(args.input, args.publicKey)),
  );
};

type ImportAlgorithm =
  | { name: "Ed25519" }
  | { name: "ECDSA"; namedCurve: "P-256" };
type SignAlgorithm = { name: "Ed25519" } | { name: "ECDSA"; hash: "SHA-256" };

const importAlgorithm = (alg: ClassicalDpopAlgorithm): ImportAlgorithm =>
  alg === "ed25519" ? { name: "Ed25519" } : { name: "ECDSA", namedCurve: "P-256" };

const signAlgorithm = (alg: ClassicalDpopAlgorithm): SignAlgorithm =>
  alg === "ed25519" ? { name: "Ed25519" } : { name: "ECDSA", hash: "SHA-256" };

const importClassicalPublicKey = async (
  alg: ClassicalDpopAlgorithm,
  rawPublicKey: Uint8Array,
): Promise<CryptoKey> => {
  if (rawPublicKey.byteLength !== expectedRawPublicKeyLength(alg)) {
    throw new Error(`Invalid ${alg} public key length.`);
  }
  const copy = new Uint8Array(new ArrayBuffer(rawPublicKey.byteLength));
  copy.set(rawPublicKey);
  return await crypto.subtle.importKey("raw", copy, importAlgorithm(alg), true, ["verify"]);
};

export const verifyDeviceSignature = async (args: {
  alg: DpopAlgorithm;
  rawPublicKey: Uint8Array;
  signature: string;
  input: string;
}): Promise<boolean> => {
  if (args.rawPublicKey.byteLength !== expectedRawPublicKeyLength(args.alg)) return false;
  try {
    const signature = base64UrlDecode(args.signature);
    if (isHybridDpopAlgorithm(args.alg)) {
      const purpose = deviceProofPurpose(args.input);
      if (!purpose) return false;
      return hybridVerify(
        args.alg,
        args.rawPublicKey,
        purpose,
        hybridDeviceProofMessage(args.input, args.rawPublicKey),
        signature,
      );
    }
    const key = await importClassicalPublicKey(args.alg, args.rawPublicKey);
    return await crypto.subtle.verify(signAlgorithm(args.alg), key, signature, textBytes(args.input));
  } catch {
    return false;
  }
};

export type DpopVerificationFailure =
  | "missing"
  | "malformed"
  | "unsupported_alg"
  | "key_mismatch"
  | "downgrade"
  | "bad_signature"
  | "stale";

export type VerifiedDeviceKey = {
  deviceKeyHash: string;
  hybrid?: { alg: HybridDpopAlgorithm; publicKey: string; pqKeyHash: string };
};

export type DpopVerificationResult =
  | ({ ok: true } & VerifiedDeviceKey)
  | { ok: false; reason: DpopVerificationFailure };

const verifiedKey = async (
  alg: DpopAlgorithm,
  rawPublicKey: Uint8Array,
): Promise<VerifiedDeviceKey> => {
  const hash = await deviceKeyHash(classicalDevicePublicKey(alg, rawPublicKey));
  return isHybridDpopAlgorithm(alg)
    ? {
        deviceKeyHash: hash,
        hybrid: { alg, publicKey: base64UrlEncode(rawPublicKey), pqKeyHash: devicePqKeyHash(rawPublicKey) },
      }
    : { deviceKeyHash: hash };
};

export const verifyDpopRequest = async (args: {
  headers: Headers;
  method: string;
  pathname: string;
  jti: string;
  requestId: string;
  expectedDeviceKeyHash: string;
  /** The capability's `dpq`: when set, only a hybrid proof with exactly that key passes. */
  expectedPqKeyHash?: string;
  now: number;
}): Promise<DpopVerificationResult> => {
  const signature = args.headers.get(GATEWAY_DPOP_HEADER)?.trim() ?? "";
  const rawKey = args.headers.get(GATEWAY_DPOP_KEY_HEADER)?.trim() ?? "";
  const tsRaw = args.headers.get(GATEWAY_DPOP_TS_HEADER)?.trim() ?? "";
  const alg = args.headers.get(GATEWAY_DPOP_ALG_HEADER)?.trim().toLowerCase() ?? "";
  if (!signature && !rawKey && !tsRaw && !alg) return { ok: false, reason: "missing" };
  if (!isDpopAlgorithm(alg)) return { ok: false, reason: "unsupported_alg" };
  if (args.expectedPqKeyHash && !isHybridDpopAlgorithm(alg)) return { ok: false, reason: "downgrade" };
  const timestamp = Number(tsRaw);
  if (
    !signature ||
    !rawKey ||
    !Number.isFinite(timestamp) ||
    signature.length > DEVICE_PROOF_MAX_SIGNATURE_CHARS ||
    rawKey.length > DEVICE_PROOF_MAX_PUBLIC_KEY_CHARS
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (Math.abs(args.now - timestamp) > GATEWAY_DPOP_MAX_SKEW_MS) {
    return { ok: false, reason: "stale" };
  }
  let publicKeyBytes: Uint8Array;
  try {
    publicKeyBytes = base64UrlDecode(rawKey);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (publicKeyBytes.byteLength !== expectedRawPublicKeyLength(alg)) {
    return { ok: false, reason: "malformed" };
  }
  const key = await verifiedKey(alg, publicKeyBytes);
  if (key.deviceKeyHash !== args.expectedDeviceKeyHash) return { ok: false, reason: "key_mismatch" };
  if (args.expectedPqKeyHash && key.hybrid?.pqKeyHash !== args.expectedPqKeyHash) {
    return { ok: false, reason: "key_mismatch" };
  }
  const valid = await verifyDeviceSignature({
    alg,
    rawPublicKey: publicKeyBytes,
    signature,
    input: dpopSigningInput({
      method: args.method,
      pathname: args.pathname,
      jti: args.jti,
      requestId: args.requestId,
      timestamp,
    }),
  });
  return valid ? { ok: true, ...key } : { ok: false, reason: "bad_signature" };
};

export const DPOP_SIGNING_INPUT_PREFIXES = [
  "stella-dpop\n",
  "stella-device-exchange\n",
] as const;
export const DEVICE_SIGNING_PROBE_INPUT = "stella-device-key-probe" as const;

export const isDelegatedDeviceSigningInput = (input: string): boolean =>
  input === DEVICE_SIGNING_PROBE_INPUT ||
  DPOP_SIGNING_INPUT_PREFIXES.some((prefix) => input.startsWith(prefix));

export const parseDeviceKeyProof = (value: unknown): GatewayDeviceKeyProof | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const proof = value as Record<string, unknown>;
  if (
    !isDpopAlgorithm(proof.alg) ||
    typeof proof.publicKey !== "string" ||
    proof.publicKey.length > DEVICE_PROOF_MAX_PUBLIC_KEY_CHARS ||
    typeof proof.signature !== "string" ||
    proof.signature.length > DEVICE_PROOF_MAX_SIGNATURE_CHARS ||
    typeof proof.timestamp !== "number" ||
    !Number.isFinite(proof.timestamp)
  ) {
    return null;
  }
  return { alg: proof.alg, publicKey: proof.publicKey, signature: proof.signature, timestamp: proof.timestamp };
};

export const verifyDeviceKeyProof = async (args: {
  proof: GatewayDeviceKeyProof;
  ownerId: string;
  gatewayOrigin: string;
  now: number;
}): Promise<DpopVerificationResult> => {
  const { proof } = args;
  if (!isDpopAlgorithm(proof.alg)) return { ok: false, reason: "unsupported_alg" };
  if (
    typeof proof.publicKey !== "string" ||
    typeof proof.signature !== "string" ||
    !Number.isFinite(proof.timestamp)
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (Math.abs(args.now - proof.timestamp) > GATEWAY_DPOP_MAX_SKEW_MS) {
    return { ok: false, reason: "stale" };
  }
  let publicKeyBytes: Uint8Array;
  try {
    publicKeyBytes = base64UrlDecode(proof.publicKey);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (publicKeyBytes.byteLength !== expectedRawPublicKeyLength(proof.alg)) {
    return { ok: false, reason: "malformed" };
  }
  const valid = await verifyDeviceSignature({
    alg: proof.alg,
    rawPublicKey: publicKeyBytes,
    signature: proof.signature,
    input: deviceExchangeSigningInput({
      ownerId: args.ownerId,
      gatewayOrigin: args.gatewayOrigin,
      timestamp: proof.timestamp,
    }),
  });
  if (!valid) return { ok: false, reason: "bad_signature" };
  return { ok: true, ...(await verifiedKey(proof.alg, publicKeyBytes)) };
};