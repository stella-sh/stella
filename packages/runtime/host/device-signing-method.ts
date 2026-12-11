import {
  base64UrlDecode,
  expectedRawPublicKeyLength,
  isHybridDpopAlgorithm,
} from "@stella/contracts/gateway/dpop";
import type {
  DeviceHybridSigner,
  DeviceInputSignature,
  DeviceSigner,
} from "@stella/node-shared/home/device.js";

export const HOST_DEVICE_SIGNING_METHOD = "host.auth.signDevice" as const;

export const HOST_DEVICE_SIGNING_PROBE = "stella-device-key-probe";

export const MAX_DEVICE_SIGNING_INPUT_LENGTH = 64 * 1024;

export type HostDeviceSigningParams = { input: string; hybrid?: true };

const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]+$/;

const parseHostDeviceSignature = (value: unknown): DeviceInputSignature => {
  const invalid = () => new Error("The Stella host returned an invalid device signature.");
  if (!value || typeof value !== "object") throw invalid();
  const result = value as Record<string, unknown>;
  const rawPublicKey = result.rawPublicKey;
  if (
    (result.alg !== "ed25519" && !isHybridDpopAlgorithm(result.alg)) ||
    !Array.isArray(rawPublicKey) ||
    rawPublicKey.length !== 32 ||
    rawPublicKey.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255) ||
    typeof result.signature !== "string" ||
    !SIGNATURE_PATTERN.test(result.signature)
  ) {
    throw invalid();
  }
  if (result.alg === "ed25519") {
    return { alg: "ed25519", rawPublicKey: rawPublicKey as number[], signature: result.signature };
  }
  if (result.alg !== "ed25519+mldsa44" || typeof result.publicKey !== "string") throw invalid();
  const publicKey = base64UrlDecode(result.publicKey);
  if (
    publicKey.byteLength !== expectedRawPublicKeyLength(result.alg) ||
    rawPublicKey.some((byte, index) => publicKey[index] !== byte)
  ) {
    throw invalid();
  }
  return {
    alg: result.alg,
    rawPublicKey: rawPublicKey as number[],
    publicKey: result.publicKey,
    signature: result.signature,
  };
};

const sameBytes = (left: ArrayLike<number>, right: ArrayLike<number>) =>
  left.length === right.length && Array.from(left).every((byte, index) => byte === right[index]);

export const createRemoteDeviceSigner = async (
  requestSignature: (params: HostDeviceSigningParams) => Promise<unknown>,
): Promise<DeviceSigner> => {
  const probe = parseHostDeviceSignature(
    await requestSignature({ input: HOST_DEVICE_SIGNING_PROBE, hybrid: true }),
  );
  const rawPublicKey = new Uint8Array(probe.rawPublicKey);
  const hybridPublicKey = probe.alg === "ed25519" ? null : probe.publicKey;

  const signWith = async (input: string, hybrid: boolean): Promise<string> => {
    if (!input || input.length > MAX_DEVICE_SIGNING_INPUT_LENGTH) {
      throw new Error("Invalid Stella device signing input.");
    }
    const result = parseHostDeviceSignature(
      await requestSignature(hybrid ? { input, hybrid: true } : { input }),
    );
    if (!sameBytes(result.rawPublicKey, rawPublicKey)) {
      throw new Error("The Stella device signing key changed unexpectedly.");
    }
    if (hybrid ? result.alg === "ed25519" || result.publicKey !== hybridPublicKey : result.alg !== "ed25519") {
      throw new Error("The Stella device signing key changed unexpectedly.");
    }
    return result.signature;
  };

  const hybrid: DeviceHybridSigner | undefined = hybridPublicKey
    ? {
        alg: "ed25519+mldsa44",
        publicKey: base64UrlDecode(hybridPublicKey),
        sign: (input) => signWith(input, true),
      }
    : undefined;
  return {
    alg: "ed25519",
    rawPublicKey,
    sign: (input) => signWith(input, false),
    ...(hybrid ? { hybrid } : {}),
  };
};