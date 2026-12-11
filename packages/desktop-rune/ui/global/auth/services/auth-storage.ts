export const BROWSER_SESSION_TOKEN_KEY = "better-auth_session_token";
const BROWSER_IDENTITY_INTENT_KEY = "stella_auth_identity_intent";
const BROWSER_CACHED_SESSION_KEY = "stella_auth_cached_session";

const LEGACY_STORAGE_KEYS = [
  "better-auth_cookie",
  "better-auth_session_data",
] as const;

const purgeLegacyStorage = (): void => {
  for (const key of LEGACY_STORAGE_KEYS) {
    try {
      window.localStorage?.removeItem(key);
    } catch {}
  }
};

export const readBrowserSessionToken = (): string => {
  purgeLegacyStorage();
  if (window.desktop) return "";
  try {
    return window.localStorage.getItem(BROWSER_SESSION_TOKEN_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
};

export const writeBrowserSessionToken = (token: string): void => {
  purgeLegacyStorage();
  if (window.desktop) {
    throw new Error("Browser auth storage is unavailable in Electron.");
  }
  const normalized = token.trim();
  if (!normalized) {
    throw new Error("The auth service did not return a session token.");
  }
  try {
    window.localStorage.setItem(BROWSER_SESSION_TOKEN_KEY, normalized);
  } catch {}
};

export const clearBrowserSessionToken = (): void => {
  purgeLegacyStorage();
  if (window.desktop) return;
  try {
    window.localStorage.removeItem(BROWSER_SESSION_TOKEN_KEY);
  } catch {}
};

export const readBrowserIdentityIntent = ():
  | "anonymous"
  | "connected"
  | null => {
  if (window.desktop) return null;
  try {
    const value = window.localStorage.getItem(BROWSER_IDENTITY_INTENT_KEY);
    return value === "anonymous" || value === "connected" ? value : null;
  } catch {
    return null;
  }
};

export const writeBrowserIdentityIntent = (
  intent: "anonymous" | "connected",
): void => {
  if (window.desktop) return;
  try {
    window.localStorage.setItem(BROWSER_IDENTITY_INTENT_KEY, intent);
  } catch {}
};

export const readBrowserCachedSession = (): unknown | null => {
  if (window.desktop) return null;
  try {
    const raw = window.localStorage.getItem(BROWSER_CACHED_SESSION_KEY);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
};

export const writeBrowserCachedSession = (session: unknown | null): void => {
  if (window.desktop) return;
  try {
    if (session) {
      window.localStorage.setItem(
        BROWSER_CACHED_SESSION_KEY,
        JSON.stringify(session),
      );
    } else {
      window.localStorage.removeItem(BROWSER_CACHED_SESSION_KEY);
    }
  } catch {}
};

/**
 * Adopt a rotated bearer from any Better Auth response. The `bearer` plugin
 * re-signs the session token on refresh, so a browser shell that keeps sending
 * the original value would eventually present a stale credential.
 */
export const captureRotatedSessionToken = (response: Response): void => {
  if (window.desktop) return;
  const rotated = response.headers.get("set-auth-token")?.trim();
  if (!rotated) return;
  writeBrowserSessionToken(rotated);
};
