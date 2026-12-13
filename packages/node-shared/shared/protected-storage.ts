type SafeStorageLike = {
  linuxDeviceKeyDirectory?: () => string;
  isEncryptionAvailable: () => boolean;
  encryptString: (plaintext: string) => Buffer;
  decryptString: (ciphertext: Buffer) => string;
};

const PROTECTED_PREFIX = "stella-protected";

let safeStorageOverride: SafeStorageLike | null | undefined;

export const setProtectedStorageProviderOverride = (
  provider: SafeStorageLike | null,
): void => {
  safeStorageOverride = provider;
};

export const linuxDeviceKeyDirectory = (creating: boolean): string | undefined => {
  if (process.platform !== "linux" || !safeStorageOverride?.linuxDeviceKeyDirectory) return;
  if (creating && (process.env.STELLA_DEV_HARNESS?.trim() === "1" || safeStorageOverride.isEncryptionAvailable())) return;
  return safeStorageOverride.linuxDeviceKeyDirectory();
};

// The bridge may have serialized the error to its message before the runner retries.
export const linuxStorageUnavailable = (error: unknown) => process.platform === "linux" &&
  /(?:^|: )(?:OS protected|Protected) storage is unavailable(?:[.;]|$)/.test(String(error));

const getSafeStorage = (): SafeStorageLike => {
  if (!safeStorageOverride) throw new Error("Protected storage is unavailable.");
  return safeStorageOverride;
};

const prefixForScope = (scope: string) => `${PROTECTED_PREFIX}:${scope}:v1:`;

export const protectValue = (scope: string, plaintext: string): string => {
  const safeStorage = getSafeStorage();
  const encrypted = safeStorage.encryptString(plaintext);
  return `${prefixForScope(scope)}${encrypted.toString("base64url")}`;
};

export type ProtectedValueRead =
  | { ok: true; value: string }
  | { ok: false; reason: "unavailable" | "undecryptable" };

export const readProtectedValue = (scope: string, value: string): ProtectedValueRead => {
  const prefix = prefixForScope(scope);
  const encoded =
    typeof value === "string" && value.startsWith(prefix) ? value.slice(prefix.length) : "";
  if (!encoded) return { ok: false, reason: "undecryptable" };
  let safeStorage: SafeStorageLike;
  try {
    safeStorage = getSafeStorage();
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  try {
    return { ok: true, value: safeStorage.decryptString(Buffer.from(encoded, "base64url")) };
  } catch {
    try {
      if (safeStorage.isEncryptionAvailable()) return { ok: false, reason: "undecryptable" };
    } catch {}
    return { ok: false, reason: "unavailable" };
  }
};

export const unprotectValue = (scope: string, value: string): string | null => {
  const read = readProtectedValue(scope, value);
  return read.ok ? read.value : null;
};

export const deleteProtectedValue = (scope: string, value: string): void => {
  void scope;
  void value;
};
