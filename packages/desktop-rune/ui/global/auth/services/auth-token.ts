import { noteFreshTokenTime } from "@stella/contracts/backend/client";
import { serverNow } from "@stella/contracts/server-clock";
import { configurePiRuntime } from "@/platform/desktop/device";
import { getStellaInteriorBridge } from "@/platform/interior/interior-bridge";
import { getJwtExpMs, parseJwtPayload } from "@/shared/lib/jwt";
import { authClient } from "@/global/auth/lib/auth-client";
import {
  getAuthSessionSnapshot,
  prefetchAuthSessionBeforeRender,
  subscribeAuthSession,
} from "@/global/auth/services/auth-session";
import {
  REQUEST_BUDGET_MS,
  withDeadline,
} from "@stella/contracts/request-deadline";

let cachedToken: string | null = null;
let tokenExpiresAt = 0;
let inflightTokenPromise: Promise<string | null> | null = null;
let tokenRequestVersion = 0;

const REFRESH_MARGIN_MS = 60_000;

/**
 * In a browser the token comes from the account's session cookie, so there is none to ask for
 * while the session says no one is signed in (each ask would be a 401). Waits for the first answer
 * about the session, then says whether anyone is signed in.
 */
const browserSessionSignedIn = async (): Promise<boolean> => {
  const settled = () => {
    const current = getAuthSessionSnapshot();
    return current.status !== "unknown" || Boolean(current.data);
  };
  if (!settled()) {
    prefetchAuthSessionBeforeRender();
    await new Promise<void>((resolve) => {
      const stop = subscribeAuthSession(() => {
        if (!settled()) return;
        stop();
        resolve();
      });
      if (settled()) {
        stop();
        resolve();
      }
    });
  }
  return getAuthSessionSnapshot().status !== "signed_out";
};

type GetAuthTokenOptions = {
  forceRefresh?: boolean;
};

const invalidateTokenCache = (): void => {
  tokenRequestVersion += 1;
  cachedToken = null;
  tokenExpiresAt = 0;
  inflightTokenPromise = null;
};

export async function getAuthToken(
  options: GetAuthTokenOptions = {},
): Promise<string | null> {
  const forceRefresh = options.forceRefresh ?? false;

  // A forced refresh skips the cached token, not one already being fetched: that fetch began after
  // the cache was last cleared (a sign-in or sign-out clears it and drops what's in flight), so it is
  // as fresh as a new one. Restarting it made everyone already waiting on it wait for a second fetch
  // (at launch the account's live client reconnects with a forced token while the first is still on
  // its way, and the chat's socket then waited on the slower of the two).
  if (forceRefresh) {
    if (inflightTokenPromise) return inflightTokenPromise;
    invalidateTokenCache();
  }

  if (!forceRefresh && cachedToken && serverNow() < tokenExpiresAt) {
    return cachedToken;
  }

  if (inflightTokenPromise) {
    return inflightTokenPromise;
  }

  const requestVersion = tokenRequestVersion;
  inflightTokenPromise = (async () => {
    try {
      return await withDeadline(
        { label: "sign-in token", timeoutMs: REQUEST_BUDGET_MS.call },
        async () => {
          if (typeof window === "undefined") return null;
          const interiorBridge = getStellaInteriorBridge();
          const systemApi = window.desktop?.system;
          let token: string | null | undefined;
          let scopedTokenExpiresAt: number | null = null;
          if (interiorBridge) {
            const scoped = await interiorBridge.getToken({ forceRefresh });
            token = scoped.token;
            scopedTokenExpiresAt = scoped.expiresAt;
          } else if (systemApi?.getAuthToken) {
            await configurePiRuntime();
            token = await systemApi.getAuthToken(
              forceRefresh ? { forceRefresh: true } : undefined,
            );
          } else if (!(await browserSessionSignedIn())) {
            token = null;
          } else {
            const result = await authClient.token();
            token = result.data?.token ?? null;
            noteFreshTokenTime(token);
          }
          if (!token) {
            if (requestVersion === tokenRequestVersion) {
              cachedToken = null;
              tokenExpiresAt = 0;
            }
            return null;
          }

          if (requestVersion !== tokenRequestVersion) {
            return token;
          }

          cachedToken = token;
          if (scopedTokenExpiresAt !== null) {
            if (scopedTokenExpiresAt <= serverNow()) {
              cachedToken = null;
              tokenExpiresAt = 0;
              return null;
            }
            tokenExpiresAt = Math.max(
              serverNow(),
              scopedTokenExpiresAt - REFRESH_MARGIN_MS,
            );
          } else {
            try {
              tokenExpiresAt = getJwtExpMs(token) - REFRESH_MARGIN_MS;
            } catch (err) {
              console.debug(
                "[auth-token] JWT parse failed, using 4-minute cache:",
                (err as Error).message,
              );
              tokenExpiresAt = serverNow() + 4 * 60 * 1000;
            }
          }

          return token;
        },
      );
    } catch (err) {
      console.debug("[auth-token] token fetch failed:", (err as Error).message);
      if (requestVersion === tokenRequestVersion) {
        cachedToken = null;
        tokenExpiresAt = 0;
      }
      return null;
    } finally {
      if (requestVersion === tokenRequestVersion) {
        inflightTokenPromise = null;
      }
    }
  })();

  return inflightTokenPromise;
}

const tokenSubject = (token: string): string | null => {
  try {
    const payload = parseJwtPayload<{ sub?: unknown }>(token);
    return typeof payload.sub === "string" && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
};

export async function getAuthTokenForSubject(
  expectedSubject: string,
): Promise<string | null> {
  const expected = expectedSubject.trim();
  if (!expected || expected !== expectedSubject) return null;
  let token = await getAuthToken();
  if (getStellaInteriorBridge()) return token;
  if (token && tokenSubject(token) === expected) return token;
  token = await getAuthToken({ forceRefresh: true });
  return token && tokenSubject(token) === expected ? token : null;
}

export async function getAuthHeaders(
  extra?: Record<string, string>,
): Promise<Record<string, string>> {
  const token = await getAuthToken();
  return {
    ...extra,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export function clearCachedToken(): void {
  invalidateTokenCache();
}
