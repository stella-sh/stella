"use client";

import { noteFreshTokenTime } from "@stella/contracts/backend/client";
import { serverNow } from "@stella/contracts/server-clock";
import {
  authClient,
  clearResponseJwt,
  consumeResponseJwt,
  getSessionGeneration,
  hasSessionToken,
} from "./auth-client";
import {
  getIdentityGeneration,
  onSessionChange,
} from "./desktop-bridge-auth";

let cachedToken: string | null = null;
let cachedTokenEpoch = -1;
let cachedTokenIdentityGen = -1;
let tokenExpiresAt = 0;
let cacheEpoch = 0;
let inflightTokenPromise: Promise<string | null> | null = null;
let inflightTokenEpoch = -1;
let hasIssuedToken = false;

const REFRESH_MARGIN_MS = 60_000;

onSessionChange((event) => {
  cachedToken = null;
  cachedTokenEpoch = -1;
  cachedTokenIdentityGen = -1;
  tokenExpiresAt = 0;
  clearResponseJwt();
  if (event.identityChanged) {
    cacheEpoch += 1;
    inflightTokenPromise = null;
    inflightTokenEpoch = -1;
    if (hasIssuedToken) {
      void import("./backend")
        .then((module) => module.reconnectBackendClient())
        .catch(() => undefined);
    }
  }
});

const parseTokenExpiresAt = (token: string): number => {
  try {
    const payload = JSON.parse(
      atob((token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/")),
    );
    if (typeof payload.exp !== "number") {
      throw new Error("Missing exp claim");
    }
    return payload.exp * 1000 - REFRESH_MARGIN_MS;
  } catch {
    return serverNow() + 4 * 60 * 1000;
  }
};

const cacheJwt = (
  token: string,
  epoch: number,
  identityGen: number,
): string => {
  cachedToken = token;
  cachedTokenEpoch = epoch;
  cachedTokenIdentityGen = identityGen;
  noteFreshTokenTime(token);
  tokenExpiresAt = parseTokenExpiresAt(token);
  hasIssuedToken = true;
  return token;
};

type GetAuthTokenOptions = {
  forceRefresh?: boolean;
};

export async function getAuthToken(
  options: GetAuthTokenOptions = {},
): Promise<string | null> {
  const forceRefresh = options.forceRefresh ?? false;

  if (!hasSessionToken()) {
    clearCachedToken();
    return null;
  }

  const generation = getSessionGeneration();
  const identityGen = getIdentityGeneration();

  if (
    cachedToken !== null &&
    (cachedTokenEpoch !== cacheEpoch || cachedTokenIdentityGen !== identityGen)
  ) {
    cachedToken = null;
    cachedTokenEpoch = -1;
    cachedTokenIdentityGen = -1;
    tokenExpiresAt = 0;
  }

  if (!forceRefresh) {
    const seeded = consumeResponseJwt(generation);
    if (seeded) {
      const expiresAt = parseTokenExpiresAt(seeded);
      if (serverNow() < expiresAt) {
        cachedToken = seeded;
        cachedTokenEpoch = cacheEpoch;
        cachedTokenIdentityGen = identityGen;
        noteFreshTokenTime(seeded);
        tokenExpiresAt = expiresAt;
        hasIssuedToken = true;
        return seeded;
      }
    }

    if (
      cachedToken &&
      cachedTokenEpoch === cacheEpoch &&
      cachedTokenIdentityGen === identityGen &&
      serverNow() < tokenExpiresAt
    ) {
      return cachedToken;
    }
  }

  if (inflightTokenPromise && inflightTokenEpoch === cacheEpoch) {
    return inflightTokenPromise;
  }

  if (forceRefresh) {
    cacheEpoch += 1;
    cachedToken = null;
    cachedTokenEpoch = -1;
    cachedTokenIdentityGen = -1;
    tokenExpiresAt = 0;
    inflightTokenPromise = null;
    inflightTokenEpoch = -1;
    clearResponseJwt();
  }

  const requestEpoch = cacheEpoch;
  const requestIdentityGen = identityGen;
  let promise: Promise<string | null> | null = null;
  promise = (async () => {
    try {
      const result = await authClient.token();
      if (
        cacheEpoch !== requestEpoch ||
        getIdentityGeneration() !== requestIdentityGen ||
        !hasSessionToken()
      ) {
        return null;
      }
      const token = result.data?.token;
      if (!token) {
        if (cacheEpoch === requestEpoch) {
          cachedToken = null;
          cachedTokenEpoch = -1;
          cachedTokenIdentityGen = -1;
          tokenExpiresAt = 0;
        }
        return null;
      }

      return cacheJwt(token, requestEpoch, requestIdentityGen);
    } catch {
      if (cacheEpoch === requestEpoch) {
        cachedToken = null;
        cachedTokenEpoch = -1;
        cachedTokenIdentityGen = -1;
        tokenExpiresAt = 0;
      }
      return null;
    } finally {
      if (inflightTokenPromise === promise) {
        inflightTokenPromise = null;
        inflightTokenEpoch = -1;
      }
    }
  })();

  inflightTokenPromise = promise;
  inflightTokenEpoch = requestEpoch;
  return promise;
}

export function clearCachedToken(): void {
  cacheEpoch += 1;
  cachedToken = null;
  cachedTokenEpoch = -1;
  cachedTokenIdentityGen = -1;
  tokenExpiresAt = 0;
  inflightTokenPromise = null;
  inflightTokenEpoch = -1;
  clearResponseJwt();
}
