import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { getStellaAppDir } from "./runtime-paths.js";
import type { SupportedImageMediaType } from "./image-payload.js";

export type { PhotonImage as PhotonImageType } from "@silvia-odwyer/photon-node";

type PhotonModule = typeof import("@silvia-odwyer/photon-node");

let photonModule: PhotonModule | null = null;
let warned = false;

export const loadPhoton = async (): Promise<PhotonModule | null> => {
  if (photonModule) return photonModule;

  // A checkout installs the runtime's dependency in its workspace. A signed slot
  // stages it beside the compiled worker instead. Neither path is the build root.
  const packages = path.join(getStellaAppDir(), "packages");
  const load = createRequire(path.join(packages, "runtime", "package.json"));
  for (const home of ["runtime", "desktop"]) {
    try {
      const photon = load(path.join(packages, home, "node_modules", "@silvia-odwyer", "photon-node")) as PhotonModule;
      if (typeof photon.PhotonImage?.new_from_byteslice === "function") return (photonModule = photon);
    } catch {
      // A failed load must not disable image input for the lifetime of the worker.
    }
  }
  // The cloud executor has no workspace node_modules: its image installs photon,
  // found by a plain import (which also keeps photon in the image's traced deps).
  try {
    const photon = await import("@silvia-odwyer/photon-node");
    if (typeof photon.PhotonImage?.new_from_byteslice === "function") return (photonModule = photon);
  } catch {
    // Fall through to the warning below.
  }
  if (!warned) {
    warned = true;
    console.warn("[images] Could not load the image decoder.");
  }
  return null;
};

export interface VerifiedDecodedImage {
  mimeType: SupportedImageMediaType;
  width: number;
  height: number;
}

const MAX_VERIFIED_DECODE_ENTRIES = 256;
const verifiedDecodeCache = new Map<string, VerifiedDecodedImage>();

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
