import { createHash } from "node:crypto";
import type { SupportedImageMediaType } from "./image-payload.js";

export type { PhotonImage as PhotonImageType } from "@silvia-odwyer/photon-node";

type PhotonModule = typeof import("@silvia-odwyer/photon-node");

let photonModule: PhotonModule | null = null;
let loadPromise: Promise<PhotonModule | null> | null = null;

export const loadPhoton = async (): Promise<PhotonModule | null> => {
  if (photonModule) {
    return photonModule;
  }
  loadPromise ??= (async () => {
    try {
      photonModule = await import("@silvia-odwyer/photon-node");
      return photonModule;
    } catch {
      photonModule = null;
      return photonModule;
    }
  })();
  return loadPromise;
};

export interface VerifiedDecodedImage {
  mimeType: SupportedImageMediaType;
  width: number;
  height: number;
}

const MAX_VERIFIED_DECODE_ENTRIES = 256;
const verifiedDecodeCache = new Map<string, VerifiedDecodedImage>();

/** Cryptographic content fingerprint for verified image byte buffers. */
export const imageBytesKey = (bytes: Uint8Array): string =>
  `${bytes.byteLength}:${createHash("sha256").update(bytes).digest("hex")}`;

export const getVerifiedDecodedImage = (
  key: string,
): VerifiedDecodedImage | undefined => {
  const entry = verifiedDecodeCache.get(key);
  if (!entry) return undefined;
  verifiedDecodeCache.delete(key);
  verifiedDecodeCache.set(key, entry);
  return entry;
};

export const rememberVerifiedDecodedImage = (
  key: string,
  info: VerifiedDecodedImage,
): void => {
  verifiedDecodeCache.delete(key);
  verifiedDecodeCache.set(key, info);
  while (verifiedDecodeCache.size > MAX_VERIFIED_DECODE_ENTRIES) {
    const oldest = verifiedDecodeCache.keys().next().value;
    if (oldest === undefined) break;
    verifiedDecodeCache.delete(oldest);
  }
};
