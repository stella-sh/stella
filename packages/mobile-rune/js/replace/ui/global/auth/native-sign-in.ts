// The phone's sign-in, on the RN app's backend contract (packages/mobile/src/lib/native-auth-client.ts
// and app/(auth)/login.tsx):
// - Google (and Apple where the native sheet can't run): better-auth's social sign-in as a
//   native client (`expo-origin`, a `stella-mobile:` callback), run through the backend's
//   expo-authorization-proxy in ASWebAuthenticationSession. The callback carries a one-time
//   token, redeemed here for the session.
// - Apple: Sign in with Apple's sheet (ASAuthorizationController) with a hashed nonce, and its
//   identity token handed to `signIn.social({ provider: "apple", idToken })`.
// Either way the account session lands in the web build's storage, and the auth state refresh
// takes the app past the sign-in screen.
// - Android (no web-auth session or Apple sheet in its app yet): Google through the desktop's
//   browser handoff (AuthDialog): the backend opens a sign-in request, Google runs in a Custom
//   Tab, and the app polls until the request completes and claims its session.

import { authClient } from "@/global/auth/lib/auth-client";
import { claimSessionToken, generateClaimSecret, hashClaimSecret } from "@/global/auth/lib/claim-secret";
import { applyAndVerifyAccountSessionToken } from "@/global/auth/services/account-connection";
import { fetchWithDeadline, isTransientRequestError, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { readBrowserSessionToken } from "@/global/auth/services/auth-storage";
import { refreshAuthSession, getAuthSessionSnapshot } from "@/global/auth/services/auth-session";
import { backendUrl } from "@/platform/backend/backend-url";
import { translateNow } from "@/shared/i18n";
import type { NativeSignIn, NativeSignInResult } from "../../../../../../desktop-rune/ui/global/auth/native-sign-in";
import { phonePost, phoneRequest, PhoneRequestError } from "../../../../../ui/native/app";

/** The scheme the backend trusts for native callbacks (`STELLA_MOBILE_SCHEME`, the RN app's). */
const SCHEME = "stella-mobile";
const CALLBACK_URL = `${SCHEME}:///chat`;
const NATIVE_HEADERS = { "expo-origin": `${SCHEME}://`, "x-skip-oauth-proxy": "true" };
const AUTH_ORIGINS = ["https://auth.stella.sh", "https://auth-dev.stella.sh"];

type SocialResult = { data?: { url?: string; redirect?: boolean } | null; error?: { message?: string; statusText?: string } | null };

const t = (key: string) => translateNow(key);
const errorOf = (r: SocialResult | undefined, fallback: string) => r?.error?.message || r?.error?.statusText || fallback;

const signedIn = () => {
  const user = (getAuthSessionSnapshot().data as { user?: { id?: string; isAnonymous?: boolean | null } } | null | undefined)?.user;
  return Boolean(user?.id && user.isAnonymous !== true);
};

/** The account session the backend just set (`set-auth-token`, which the auth client keeps), made the app's. */
async function adoptSession(): Promise<NativeSignInResult> {
  if (!readBrowserSessionToken()) return { error: t("mobile.login.appleCompleteFailed") };
  authClient.updateSession();
  await refreshAuthSession();
  return signedIn() ? { ok: true } : { error: t("mobile.login.appleCompleteFailed") };
}

async function redeemOneTimeToken(ott: string): Promise<NativeSignInResult> {
  const result = (await authClient.oneTimeToken.verify({ token: ott })) as SocialResult;
  if (result?.error) return { error: errorOf(result, "Sign-in could not complete.") };
  return await adoptSession();
}

/** The social sign-in's provider URL, opened through the backend's proxy (it binds the OAuth state to the web session) in ASWebAuthenticationSession. */
async function webSignIn(provider: "google" | "apple", loginHint: string | null | undefined, startFailed: string): Promise<NativeSignInResult> {
  const result = (await authClient.signIn.social({
    provider,
    callbackURL: CALLBACK_URL,
    disableRedirect: true,
    ...(loginHint ? { loginHint } : {}),
    fetchOptions: { headers: NATIVE_HEADERS },
  })) as SocialResult;
  const authorizationURL = result?.data?.url;
  if (result?.error || !authorizationURL) return { error: errorOf(result, startFailed) };
  const redirectURI = new URL(authorizationURL).searchParams.get("redirect_uri");
  const callbackOrigin = redirectURI ? new URL(redirectURI).origin : null;
  const base = callbackOrigin && [new URL(backendUrl!).origin, ...AUTH_ORIGINS].includes(callbackOrigin) ? callbackOrigin : backendUrl!.replace(/\/+$/, "");
  const proxyURL = `${base}/api/auth/expo-authorization-proxy?${new URLSearchParams({ authorizationURL })}`;
  let returned: string;
  try {
    returned = (await phoneRequest<{ url: string }>("auth.webSession", { url: proxyURL, callbackScheme: SCHEME })).url;
  } catch (error) {
    if (error instanceof PhoneRequestError && error.code === "canceled") return { canceled: true };
    return { error: error instanceof Error ? error.message : startFailed };
  }
  const url = new URL(returned);
  const failure = url.searchParams.get("error");
  const ott = (url.searchParams.get("ott") ?? new URLSearchParams(url.hash.replace(/^#/, "")).get("ott"))?.trim();
  if (!ott) return { error: failure ? `Sign-in failed (${failure}).` : "The sign-in didn't return to Stella." };
  return await redeemOneTimeToken(ott);
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function appleSignIn(): Promise<NativeSignInResult> {
  const raw = hex(__native.random(32));
  const nonce = hex(__native.digest("SHA-256", new TextEncoder().encode(raw)));
  let credential: AppleCredential;
  try {
    credential = await phoneRequest<AppleCredential>("auth.apple", { nonce });
  } catch (error) {
    if (error instanceof PhoneRequestError && error.code === "canceled") return { canceled: true };
    // No Sign in with Apple here (a build without the entitlement, a device without an Apple
    // Account): Apple's web sign-in, as the RN app uses off iOS.
    if (error instanceof PhoneRequestError && error.code === "unavailable") return await webSignIn("apple", null, t("mobile.login.appleStartFailed"));
    return { error: error instanceof Error ? error.message : t("mobile.login.appleStartFailed") };
  }
  const result = (await authClient.signIn.social({
    provider: "apple",
    idToken: { token: credential.identityToken, nonce },
    fetchOptions: { headers: NATIVE_HEADERS },
  })) as SocialResult;
  if (result?.error) return { error: errorOf(result, t("mobile.login.appleCompleteFailed")) };
  const adopted = await adoptSession();
  if ("ok" in adopted && credential.authorizationCode) await keepAppleGrant(credential.authorizationCode, credential.clientId);
  return adopted;
}

type AppleCredential = { identityToken: string; authorizationCode?: string; clientId?: string };

/**
 * Hands Apple's one-time authorization code to the backend, which trades it for the refresh
 * token it needs to revoke Stella's Apple access when the account is deleted (Apple TN3194).
 * The code lasts five minutes, so it goes now; sign-in has already succeeded either way.
 */
async function keepAppleGrant(code: string, clientId: string | undefined): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = (await authClient.$fetch("/apple/authorization-code", {
        method: "POST",
        body: { code, ...(clientId ? { clientId } : {}) },
      })) as { error?: { status?: number; message?: string } | null };
      if (!result?.error) return;
      console.warn(`[sign-in] Apple grant not kept: ${result.error.message ?? result.error.status}`);
      if ((result.error.status ?? 500) < 500) return;
    } catch (error) {
      console.warn(`[sign-in] Apple grant not kept: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const LINK_POLL_INTERVAL_MS = 2_500;
const LINK_TIMEOUT_MS = 2 * 60_000;
/**
 * After the user comes back from the Custom Tab, how long a sign-in still pending gets before it
 * counts as cancelled: the backend completes the request before the browser leaves its Continue
 * page, so this only covers backing out while that POST (up to its 2.5 s twin-submit wait) is in flight.
 */
const LINK_RETURN_GRACE_MS = 8_000;
const LINK_RETURN_POLL_MS = 1_000;

/**
 * The Custom Tab covers the app (`app.visible` → `visibilitychange`); coming back to the app
 * without finishing is how a cancel looks on Android, since the tab has no result of its own.
 */
function watchReturn() {
  let left = document.visibilityState === "hidden";
  let returnedAt: number | null = null;
  let wake: (() => void) | null = null;
  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      left = true;
      returnedAt = null;
    } else if (left && returnedAt === null) {
      returnedAt = Date.now();
      wake?.();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);
  return {
    returnedAt: () => returnedAt,
    /** Waits `ms`, or less when the user comes back to the app meanwhile. */
    wait: (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          wake = null;
          resolve();
        }
        wake = done;
      }),
    stop: () => document.removeEventListener("visibilitychange", onVisibility),
  };
}

/** Android: Google in a Custom Tab, through the backend's sign-in request (`desktop-social`) that the app polls and claims. */
async function linkSignIn(loginHint: string | null | undefined): Promise<NativeSignInResult> {
  const startFailed = t("global.auth.googleStartFailed");
  const base = backendUrl!.replace(/\/+$/, "");
  const claimSecret = generateClaimSecret();
  const start = await fetchWithDeadline(
    fetch,
    `${base}/api/auth/desktop-social/start`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: "google", claimHash: await hashClaimSecret(claimSecret) }) },
    { label: "sign-in", timeoutMs: REQUEST_BUDGET_MS.call },
  );
  const request = (await start.json().catch(() => null)) as { requestId?: string; callbackURL?: string; error?: string } | null;
  if (!start.ok || !request?.requestId || !request.callbackURL) return { error: request?.error || startFailed };
  const result = (await authClient.signIn.social({
    provider: "google",
    callbackURL: request.callbackURL,
    disableRedirect: true,
    ...(loginHint ? { loginHint } : {}),
  })) as SocialResult;
  const url = result?.data?.url;
  if (result?.error || !url) return { error: errorOf(result, startFailed) };
  const away = watchReturn();
  try {
    phonePost({ cmd: "openURL", url, inApp: true });
    return await pollLink(base, request.requestId, claimSecret, away);
  } finally {
    away.stop();
  }
}

async function pollLink(base: string, requestId: string, claimSecret: string, away: ReturnType<typeof watchReturn>): Promise<NativeSignInResult> {
  const deadline = Date.now() + LINK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const returnedAt = away.returnedAt();
    if (returnedAt !== null && Date.now() - returnedAt > LINK_RETURN_GRACE_MS) return { canceled: true };
    await away.wait(returnedAt === null ? LINK_POLL_INTERVAL_MS : LINK_RETURN_POLL_MS);
    const response = await fetchWithDeadline(fetch, `${base}/api/auth/link/status?requestId=${encodeURIComponent(requestId)}`, {}, { label: "sign-in status", timeoutMs: REQUEST_BUDGET_MS.lookup }).catch((error: unknown) => {
      if (isTransientRequestError(error)) return null;
      throw error;
    });
    if (!response?.ok) continue;
    const status = ((await response.json().catch(() => null)) as { status?: string } | null)?.status;
    if (status === "completed") {
      const token = await claimSessionToken(base, requestId, claimSecret);
      if (!token) return { error: t("global.auth.finishFailed") };
      await applyAndVerifyAccountSessionToken(token);
      return signedIn() ? { ok: true } : { error: t("global.auth.finishFailed") };
    }
    if (status === "expired") return { error: t("global.auth.browserStale") };
  }
  return { error: t("global.auth.browserStale") };
}

const guard = (run: () => Promise<NativeSignInResult>) => async (): Promise<NativeSignInResult> => {
  try {
    return await run();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};

export type { NativeSignIn, NativeSignInResult };

/**
 * iOS runs the web-auth sheet and Apple's own. Android's app has neither (`auth.webSession`,
 * `auth.apple`) yet: Google goes through the browser handoff, and Apple isn't offered.
 */
export const nativeSignIn: NativeSignIn | null =
  __native.env.platform === "ios"
    ? {
        google: (loginHint) => guard(() => webSignIn("google", loginHint, t("mobile.login.googleStartFailed")))(),
        apple: guard(appleSignIn),
      }
    : {
        google: (loginHint) => guard(() => linkSignIn(loginHint))(),
        apple: null,
      };
