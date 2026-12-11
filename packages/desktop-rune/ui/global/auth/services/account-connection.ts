import { authClient } from "@/global/auth/lib/auth-client";
import {
  getAuthSessionSnapshot,
  refreshAuthSession,
} from "@/global/auth/services/auth-session";
import { writeBrowserSessionToken } from "@/global/auth/services/auth-storage";
import {
  backendUrl,
  trustedAuthOrigins,
} from "@/platform/backend/backend-url";
import { platformCapabilities } from "@/platform/capabilities";
import { captchaHeaders } from "@/platform/auth/challenge-token";
import {
  fetchWithDeadline,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";

type BrowserCallbackLocation = Pick<Location, "origin" | "pathname">;

export const getBrowserSocialCallbackUrl = (
  location: BrowserCallbackLocation,
  website = platformCapabilities.website,
): string =>
  new URL(website ? "/chat" : location.pathname, location.origin).toString();

const isSecureOrLoopback = (url: URL): boolean =>
  url.protocol === "https:" ||
  (url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1"));

const readBrowserSocialBridgeCallback = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  try {
    const callback = new URL(raw);
    const requestIds = callback.searchParams.getAll("requestId");
    if (
      !trustedAuthOrigins.has(callback.origin) ||
      callback.username ||
      callback.password ||
      !isSecureOrLoopback(callback) ||
      callback.pathname !== "/api/auth/browser-social/verify" ||
      callback.hash ||
      callback.searchParams.has("ott") ||
      requestIds.length !== 1 ||
      !/^[A-Za-z0-9_-]{32,64}$/.test(requestIds[0] ?? "") ||
      Array.from(callback.searchParams.keys()).some(
        (key) => key !== "requestId",
      )
    ) {
      return null;
    }
    return callback.toString();
  } catch {
    return null;
  }
};

export const startBrowserGoogleSignIn = async () => {
  const siteUrl = backendUrl || null;
  if (!siteUrl) {
    throw new Error("Stella's sign-in service is not configured.");
  }
  const response = await fetchWithDeadline(
    fetch,
    `${siteUrl}/api/auth/browser-social/start`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        returnTo: getBrowserSocialCallbackUrl(window.location),
      }),
    },
    { label: "sign-in", timeoutMs: REQUEST_BUDGET_MS.call },
  );
  const data = (await response.json().catch(() => null)) as {
    callbackURL?: unknown;
  } | null;
  const callbackURL = readBrowserSocialBridgeCallback(data?.callbackURL);
  if (!response.ok || !callbackURL) {
    throw new Error("Browser account callback could not be registered.");
  }
  const result = await authClient.signIn.social({
    provider: "google",
    callbackURL,
    disableRedirect: true,
  });
  const url = result.data?.url;
  if (!result.error && url) openSignInPage(url);
  return result;
};

/** On stella.sh/chat the app runs in a frame, and Google's sign-in page refuses to be framed. */
const openSignInPage = (url: string): void => {
  if (!isSecureOrLoopback(new URL(url))) {
    throw new Error("The sign-in page address is not secure.");
  }
  const page = window.top && window.top !== window ? window.top : window;
  try {
    page.location.href = url;
  } catch {
    window.location.href = url;
  }
};

export type MagicLinkSendRequest = {
  headers: Record<string, string>;
  body: { email: string };
};

export const buildMagicLinkSendRequest = (
  email: string,
  turnstileToken?: string,
): MagicLinkSendRequest => ({
  headers: {
    "Content-Type": "application/json",
    ...captchaHeaders(turnstileToken),
  },
  body: { email },
});

const readConnectedAccountOwnerId = (): string | null => {
  const data = getAuthSessionSnapshot().data as
    | {
        user?: {
          id?: string | null;
          isAnonymous?: boolean | null;
        } | null;
      }
    | null
    | undefined;
  const ownerId = data?.user?.id?.trim();
  return ownerId && data?.user?.isAnonymous !== true ? ownerId : null;
};

export const applyAndVerifyAccountSessionToken = async (
  sessionToken: string,
): Promise<void> => {
  const normalized = sessionToken.trim();
  if (!normalized) {
    throw new Error("Missing account session token.");
  }

  if (window.desktop) {
    const applySessionToken = window.desktop.system.applyAuthSessionToken;
    if (!applySessionToken) {
      throw new Error("Desktop account session storage is unavailable.");
    }
    const result = await applySessionToken(normalized);
    if (!result?.ok) {
      throw new Error("Desktop account session storage rejected the token.");
    }
  } else {
    writeBrowserSessionToken(normalized);
    authClient.updateSession();
  }

  await refreshAuthSession();
  if (!readConnectedAccountOwnerId()) {
    throw new Error("The connected account session could not be verified.");
  }
};
