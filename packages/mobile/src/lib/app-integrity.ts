import * as AppIntegrity from "@expo/app-integrity";
import {
  APP_INTEGRITY_CHALLENGE_PATH,
  appIntegrityChallengeString,
  encodeAppIntegrityProof,
  type AppIntegrityChallengeRequest,
  type AppIntegrityChallengeResponse,
  type AppIntegrityProof,
  type AppIntegrityPurpose,
} from "@stella/contracts/app-integrity";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "./secure-store";
import { Platform } from "react-native";
import { REQUEST_BUDGET_MS, withDeadline } from "@stella/contracts/request-deadline";
import { env } from "../config/env";
import { fetchWithinDeadline } from "./cloud-request";
import {
  AppAttestKeyInvalidError,
  createAppAttestKeys,
  type AppAttestProof,
  type IntegrityRejection,
} from "./app-attest-key";

const LEGACY_KEY_ID_STORAGE_KEY = "stella-app-attest.key-id";
const LEGACY_ATTESTED_STORAGE_KEY = "stella-app-attest.attested";
const APP_ATTEST_RECORD_STORAGE_KEY = "stella-app-attest.v2.record";
const APP_ATTEST_INSTALL_STORAGE_KEY = "stella-app-attest.install";

let playIntegrityProviderPromise: Promise<void> | null = null;

// The record is device-only (never restored onto another device from a backup) and tied to an
// install id kept outside the keychain, which a reinstall clears while keychain items survive.
const appAttestKeys = createAppAttestKeys({
  native: {
    generateKey: () =>
      withDeadline({ label: "Creating the App Attest key", timeoutMs: REQUEST_BUDGET_MS.call }, () =>
        AppIntegrity.generateKeyAsync(),
      ),
    attestKey: (keyId, challenge) => AppIntegrity.attestKeyAsync(keyId, challenge),
    generateAssertion: (keyId, challenge) => AppIntegrity.generateAssertionAsync(keyId, challenge),
  },
  store: {
    read: () => SecureStore.getDeviceOnlyItemAsync(APP_ATTEST_RECORD_STORAGE_KEY),
    write: (value) => SecureStore.setDeviceOnlyItemAsync(APP_ATTEST_RECORD_STORAGE_KEY, value),
    clear: async () => {
      await SecureStore.deleteDeviceOnlyItemAsync(APP_ATTEST_RECORD_STORAGE_KEY);
      await SecureStore.deleteItemAsync(LEGACY_KEY_ID_STORAGE_KEY).catch(() => undefined);
      await SecureStore.deleteItemAsync(LEGACY_ATTESTED_STORAGE_KEY).catch(() => undefined);
    },
    installId: async () => {
      const existing = (await AsyncStorage.getItem(APP_ATTEST_INSTALL_STORAGE_KEY))?.trim();
      if (existing) return existing;
      const created = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      await AsyncStorage.setItem(APP_ATTEST_INSTALL_STORAGE_KEY, created);
      return created;
    },
  },
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readChallengeResponse = (
  value: unknown,
): AppIntegrityChallengeResponse | null => {
  if (!isRecord(value)) return null;
  if (
    typeof value.nonce !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(value.nonce) ||
    typeof value.expiresAt !== "number" ||
    !Number.isFinite(value.expiresAt)
  ) {
    return null;
  }
  return { nonce: value.nonce, expiresAt: value.expiresAt };
};

const readErrorMessage = (value: unknown): string | null => {
  if (!isRecord(value)) return null;
  if (typeof value.message === "string" && value.message.trim()) {
    return value.message.trim();
  }
  if (typeof value.error === "string" && value.error.trim()) {
    return value.error.trim();
  }
  return null;
};

const requestChallenge = async (
  purpose: AppIntegrityPurpose,
): Promise<AppIntegrityChallengeResponse> => {
  const body = { purpose } satisfies AppIntegrityChallengeRequest;
  const response = await fetchWithinDeadline(
    `${env.backendUrl}${APP_INTEGRITY_CHALLENGE_PATH}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    { label: "Starting app verification", timeoutMs: REQUEST_BUDGET_MS.call },
  );
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      readErrorMessage(value) ?? "Could not start app verification.",
    );
  }
  const challenge = readChallengeResponse(value);
  if (!challenge || challenge.expiresAt <= 0) {
    throw new Error("App verification returned an invalid challenge.");
  }
  return challenge;
};

const createIosProof = async (
  purpose: AppIntegrityPurpose,
  nonce: string,
): Promise<{ proof: AppIntegrityProof; key: AppAttestProof }> => {
  const key = await appAttestKeys.prove(appIntegrityChallengeString(purpose, nonce));
  return { proof: { platform: "ios", purpose, nonce, ...key }, key };
};

const preparePlayIntegrityProvider = async (): Promise<void> => {
  if (!playIntegrityProviderPromise) {
    playIntegrityProviderPromise = withDeadline(
      { label: "Preparing Play Integrity", timeoutMs: REQUEST_BUDGET_MS.call },
      () => AppIntegrity.prepareIntegrityTokenProviderAsync(env.playIntegrityProjectNumber),
    ).catch((error: unknown) => {
      playIntegrityProviderPromise = null;
      throw error;
    });
  }
  return await playIntegrityProviderPromise;
};

export const deriveAndroidRequestHash = (challenge: string): string => {
  let binary = "";
  for (const byte of sha256(utf8ToBytes(challenge))) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};

const requestPlayIntegrityToken = async (requestHash: string) => {
  const request = async () => {
    await preparePlayIntegrityProvider();
    return await AppIntegrity.requestIntegrityCheckAsync(requestHash);
  };

  try {
    return await request();
  } catch {
    playIntegrityProviderPromise = null;
    return await request();
  }
};

const createAndroidProof = async (
  purpose: AppIntegrityPurpose,
  nonce: string,
): Promise<AppIntegrityProof> => {
  const challenge = appIntegrityChallengeString(purpose, nonce);
  const requestHash = deriveAndroidRequestHash(challenge);
  const token = await requestPlayIntegrityToken(requestHash);
  return { platform: "android", purpose, nonce, token };
};

const withProofDeadline = <T>(create: () => Promise<T>) =>
  withDeadline({ label: "App verification", timeoutMs: REQUEST_BUDGET_MS.slow }, create);

type PreparedProof = { header: string; key: AppAttestProof | null };

const prepareProof = async (purpose: AppIntegrityPurpose): Promise<PreparedProof | undefined> => {
  if (!env.backendUrl) return undefined;

  if (Platform.OS === "ios") {
    if (!AppIntegrity.isSupported) return undefined;
    const challenge = await requestChallenge(purpose);
    const { proof, key } = await withProofDeadline(() => createIosProof(purpose, challenge.nonce));
    return { header: encodeAppIntegrityProof(proof), key };
  }

  if (Platform.OS === "android") {
    if (!env.playIntegrityProjectNumber) return undefined;
    const challenge = await requestChallenge(purpose);
    const proof = await withProofDeadline(() => createAndroidProof(purpose, challenge.nonce));
    return { header: encodeAppIntegrityProof(proof), key: null };
  }

  return undefined;
};

export const getAppIntegrityProof = async (
  purpose: AppIntegrityPurpose,
): Promise<string | undefined> => (await prepareProof(purpose))?.header;

const integrityCodeOf = (value: unknown): string | null => {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return null;
  for (const candidate of [value.code, value.error]) {
    if (typeof candidate === "string" && candidate.startsWith("integrity_")) return candidate;
  }
  return isRecord(value.error) ? integrityCodeOf(value.error) : null;
};

/** What a response body says about the integrity proof it was sent with. */
export const integrityRejectionOf = (value: unknown): IntegrityRejection => {
  const code = integrityCodeOf(value);
  if (code === "integrity_key_unknown") return "key_unknown";
  if (code === "integrity_invalid") return "invalid";
  return null;
};

export const isIntegrityKeyUnknown = (value: unknown): boolean =>
  integrityRejectionOf(value) === "key_unknown";

/**
 * Sends a request with a fresh proof. On iOS the key counts as registered only when the server
 * accepts the request; a definitively dead key is replaced and the request retried once with a
 * new key and challenge.
 */
export const requestWithAppIntegrity = async <Result>(args: {
  purpose: AppIntegrityPurpose;
  request: (proof: string | undefined) => Promise<Result>;
  isAccepted: (result: Result) => boolean;
  integrityRejection: (result: Result) => IntegrityRejection;
}): Promise<Result> => {
  const send = async (): Promise<{ result: Result; retry: boolean }> => {
    let prepared: PreparedProof | undefined;
    try {
      prepared = await prepareProof(args.purpose);
    } catch (error) {
      if (error instanceof AppAttestKeyInvalidError) return { result: undefined as never, retry: true };
      throw error;
    }
    const result = await args.request(prepared?.header);
    const key = prepared?.key;
    if (!key) return { result, retry: false };
    if (args.isAccepted(result)) {
      await appAttestKeys.accepted(key.keyId);
      return { result, retry: false };
    }
    return { result, retry: await appAttestKeys.rejected(key, args.integrityRejection(result)) };
  };
  const first = await send();
  if (!first.retry) return first.result;
  const second = await send();
  if (second.retry) throw new Error("App verification couldn't set up a new key. Try again.");
  return second.result;
};
