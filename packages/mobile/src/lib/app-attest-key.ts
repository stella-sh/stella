/**
 * The iOS App Attest key's life on this install. Apple lets a key be attested once, and the key
 * lives in this device's Secure Enclave only, so:
 * - "fresh": generated, never attested; the next proof attests it.
 * - "pending": attested here, but the server hasn't confirmed it stored the key; the next proof
 *   asserts, which the server accepts only if it did. Attesting again would be refused by Apple.
 * - "registered": the server accepted a request carrying this key.
 * A definitive refusal (Apple says the key is invalid, the server doesn't know the key, or the
 * server rejected its attestation) throws the key away in memory and storage together, and the
 * request is retried once with a new key and a new challenge. A temporary Apple or network
 * failure keeps the key.
 */

export type AppAttestKeyState = "fresh" | "pending" | "registered";

export type AppAttestRecord = { keyId: string; state: AppAttestKeyState; install: string };

export type AppAttestStore = {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  clear(): Promise<void>;
  /** Survives app updates but not reinstall: a keychain record from before a reinstall is dead. */
  installId(): Promise<string>;
};

export type AppAttestNative = {
  generateKey(): Promise<string>;
  attestKey(keyId: string, challenge: string): Promise<string>;
  generateAssertion(keyId: string, challenge: string): Promise<string>;
};

export type IntegrityRejection = "key_unknown" | "invalid" | null;

export type AppAttestProof =
  | { keyId: string; attestation: string }
  | { keyId: string; assertion: string };

/** expo-app-integrity's code for DCError.invalidKey. */
export const APP_ATTEST_INVALID_KEY_CODE = "ERR_APP_INTEGRITY_INVALID_KEY";

export class AppAttestKeyInvalidError extends Error {
  constructor(readonly keyId: string) {
    super("App Attest says this key is no longer valid.");
    this.name = "AppAttestKeyInvalidError";
  }
}

const isInvalidKey = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === APP_ATTEST_INVALID_KEY_CODE;

const parseRecord = (raw: string | null): AppAttestRecord | null => {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<AppAttestRecord>;
    if (
      typeof value.keyId !== "string" ||
      !value.keyId.trim() ||
      typeof value.install !== "string" ||
      (value.state !== "fresh" && value.state !== "pending" && value.state !== "registered")
    ) {
      return null;
    }
    return { keyId: value.keyId, state: value.state, install: value.install };
  } catch {
    return null;
  }
};

export const createAppAttestKeys = (deps: { native: AppAttestNative; store: AppAttestStore }) => {
  let cached: AppAttestRecord | null = null;
  let loading: Promise<AppAttestRecord> | null = null;

  const save = async (record: AppAttestRecord) => {
    await deps.store.write(JSON.stringify(record));
    cached = record;
  };

  const load = async (): Promise<AppAttestRecord> => {
    const install = await deps.store.installId();
    const stored = parseRecord(await deps.store.read());
    if (stored && stored.install === install) return stored;
    if (stored) await deps.store.clear();
    const keyId = (await deps.native.generateKey()).trim();
    if (!keyId) throw new Error("App verification could not create an App Attest key.");
    const record: AppAttestRecord = { keyId, state: "fresh", install };
    await deps.store.write(JSON.stringify(record));
    return record;
  };

  const current = async (): Promise<AppAttestRecord> => {
    if (cached) return cached;
    if (!loading) {
      loading = load().finally(() => {
        loading = null;
      });
    }
    cached = await loading;
    return cached;
  };

  /** Forgets the key everywhere at once, so no later read finds it again. */
  const discard = async (keyId: string) => {
    if (cached && cached.keyId !== keyId) return;
    cached = null;
    const stored = parseRecord(await deps.store.read());
    if (!stored || stored.keyId === keyId) await deps.store.clear();
  };

  const prove = async (challenge: string): Promise<AppAttestProof> => {
    const record = await current();
    try {
      if (record.state === "fresh") {
        const attestation = await deps.native.attestKey(record.keyId, challenge);
        await save({ ...record, state: "pending" });
        return { keyId: record.keyId, attestation };
      }
      const assertion = await deps.native.generateAssertion(record.keyId, challenge);
      return { keyId: record.keyId, assertion };
    } catch (error) {
      if (!isInvalidKey(error)) throw error;
      await discard(record.keyId);
      throw new AppAttestKeyInvalidError(record.keyId);
    }
  };

  /** The server accepted a request carrying this key. */
  const accepted = async (keyId: string) => {
    const record = cached ?? parseRecord(await deps.store.read());
    if (!record || record.keyId !== keyId || record.state === "registered") return;
    await save({ ...record, state: "registered" });
  };

  /** Returns true when the key is dead and the request should be retried with a new one. */
  const rejected = async (proof: AppAttestProof, rejection: IntegrityRejection): Promise<boolean> => {
    const dead = rejection === "key_unknown" || (rejection === "invalid" && "attestation" in proof);
    if (dead) await discard(proof.keyId);
    return dead;
  };

  return { prove, accepted, rejected, peek: async () => cached ?? parseRecord(await deps.store.read()) };
};

export type AppAttestKeys = ReturnType<typeof createAppAttestKeys>;
