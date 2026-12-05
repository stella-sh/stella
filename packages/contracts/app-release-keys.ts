import type { AppReleasePublicKey } from "./app-release.js";

/** Publisher keys every desktop trusts for app releases ("<keyId>" + base64 ed25519+mldsa65 public key). */
export const APP_RELEASE_PUBLIC_KEYS: readonly AppReleasePublicKey[] = [];