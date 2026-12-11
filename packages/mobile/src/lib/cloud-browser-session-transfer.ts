import "./secure-random";
import { hybridPins } from "./hybrid-peers";
import { serverNow } from "@stella/contracts/server-clock";
import {
  CLOUD_BROWSER_SESSION_TRANSFER_HYBRID_ALGORITHM,
} from "@stella/contracts/cloud-browser";
import { XWING_PUBLIC_KEY_BYTES, xwingEncapsulate } from "@stella/contracts/pq-hybrid";
import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { getRandomBytes } from "expo-crypto";
import {
  captureCloudBrowserCookies,
  isCloudBrowserSessionCaptureAvailable,
  type CapturedCloudBrowserCookie,
} from "../../modules/stella-cloud-browser-session";
import { base64UrlToBytes, bytesToBase64Url } from "./base64url";
import type {
  CloudBrowserEncryptedSessionTransfer,
  CloudBrowserSessionTransferCapability,
} from "./cloud-browser";

const ALGORITHM = "x25519-hkdf-sha256-aes-256-gcm-v1" as const;
const MAX_PLAINTEXT_BYTES = 32 * 1024;
const GATEWAY_PEER = "browser-gateway";
const DOWNGRADED = "The secure browser's transfer key came without its post-quantum half, so the session was not sent.";

const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
    .join(",")}}`;
};

const cookieAppliesToOrigin = (
  cookie: CapturedCloudBrowserCookie,
  origin: URL,
): boolean => {
  const domain = cookie.domain.replace(/^\./u, "").toLowerCase();
  const hostname = origin.hostname.toLowerCase();
  return hostname === domain || hostname.endsWith(`.${domain}`);
};

const transferAad = (args: {
  capabilityId: string;
  interactionId: string;
  interactionRevision: number;
  displayOrigin: string;
  hybrid: boolean;
}): Uint8Array => {
  const { hybrid, ...binding } = args;
  return utf8ToBytes(
    stableJson({
      schemaVersion: 1,
      purpose: "stella-cloud-browser-session-transfer",
      ...(hybrid ? { algorithm: CLOUD_BROWSER_SESSION_TRANSFER_HYBRID_ALGORITHM } : {}),
      ...binding,
    }),
  );
};

const hybridKeyOf = (
  capability: CloudBrowserSessionTransferCapability,
): Uint8Array | null => {
  if (capability.hybridPublicKey === undefined) return null;
  const bytes = base64UrlToBytes(capability.hybridPublicKey);
  return bytes.byteLength === XWING_PUBLIC_KEY_BYTES ? bytes : null;
};

export const canCaptureCloudBrowserSession =
  isCloudBrowserSessionCaptureAvailable;

export const captureAndEncryptCloudBrowserSession = async (args: {
  interactionId: string;
  interactionRevision: number;
  displayOrigin: string;
  loginUrl: string;
  capability: CloudBrowserSessionTransferCapability;
}): Promise<CloudBrowserEncryptedSessionTransfer> => {
  const origin = new URL(args.displayOrigin);
  const loginUrl = new URL(args.loginUrl);
  if (
    origin.protocol !== "https:" ||
    loginUrl.origin !== origin.origin ||
    args.capability.algorithm !== ALGORITHM ||
    args.capability.interactionId !== args.interactionId ||
    args.capability.revision !== args.interactionRevision ||
    args.capability.expiresAt <= serverNow()
  ) {
    throw new Error("Invalid cloud browser transfer boundary.");
  }
  const hybridKey = hybridKeyOf(args.capability);
  if (args.capability.hybridPublicKey !== undefined && !hybridKey) {
    throw new Error("Invalid cloud browser transfer boundary.");
  }
  const pins = hybridPins("browser-transfer");
  if (!hybridKey && pins.has(GATEWAY_PEER)) throw new Error(DOWNGRADED);
  const cookies = (
    await captureCloudBrowserCookies(loginUrl.toString())
  ).filter((cookie) => cookieAppliesToOrigin(cookie, origin));
  if (cookies.length === 0) {
    throw new Error("No sign-in cookies were found for this site.");
  }
  const plaintext = utf8ToBytes(stableJson({ cookies, origins: [] as const }));
  if (plaintext.byteLength > MAX_PLAINTEXT_BYTES) {
    throw new Error("The site session is too large to transfer.");
  }
  const aad = transferAad({
    capabilityId: args.capability.capabilityId,
    interactionId: args.interactionId,
    interactionRevision: args.interactionRevision,
    displayOrigin: origin.origin,
    hybrid: hybridKey !== null,
  });
  const salt = utf8ToBytes(bytesToHex(sha256(aad)));
  const iv = getRandomBytes(12);
  if (!hybridKey && pins.has(GATEWAY_PEER)) throw new Error(DOWNGRADED);
  if (hybridKey) {
    if (!pins.has(GATEWAY_PEER)) pins.add(GATEWAY_PEER);
    const { cipherText, sharedSecret } = xwingEncapsulate(hybridKey);
    const key = hkdf(sha256, sharedSecret, salt, aad, 32);
    return {
      schemaVersion: 1,
      algorithm: CLOUD_BROWSER_SESSION_TRANSFER_HYBRID_ALGORITHM,
      capabilityId: args.capability.capabilityId,
      encapsulation: bytesToBase64Url(cipherText),
      iv: bytesToBase64Url(iv),
      ciphertext: bytesToBase64Url(gcm(key, iv, aad).encrypt(plaintext)),
    };
  }
  const secretKey = getRandomBytes(32);
  const clientPublicKey = x25519.getPublicKey(secretKey);
  const sharedSecret = x25519.getSharedSecret(
    secretKey,
    base64UrlToBytes(args.capability.publicKey),
  );
  const key = hkdf(sha256, sharedSecret, salt, aad, 32);
  return {
    schemaVersion: 1,
    algorithm: ALGORITHM,
    capabilityId: args.capability.capabilityId,
    clientPublicKey: bytesToBase64Url(clientPublicKey),
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(gcm(key, iv, aad).encrypt(plaintext)),
  };
};
