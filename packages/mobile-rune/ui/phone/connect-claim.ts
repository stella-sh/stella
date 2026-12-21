// Finishing a Google connection on the phone. Google's sign-in ends on the "Finish in Stella" page,
// which opens the app with a one-time code (`stella://connect?code=…`, `stella-rune://` on
// Android: contracts/backend/integrations.ts connectClaimLinkFor). The code is redeemed here with
// `integrations.finishConnect` in the account signed in on this phone, which is what keeps a
// forwarded link from attaching someone else's Google account. Sign-in opens in the system's web
// sign-in (`auth.webSession`), which closes itself on that link and hands it back; a link that opens
// the app any other way (from a cold start, or a browser) arrives as `open-url`. The code is never logged.

import { GOOGLE_OAUTH_CALLBACK_PATH, parseConnectClaimLink } from "@stella/contracts/backend/integrations";
import { BackendRequestError } from "@stella/contracts/backend/client";
import { showToast } from "@/kit";
import { translateNow } from "@/shared/i18n";
import { accountBoundClient, readBackendAccountSubject } from "@/platform/backend/backend-client";
import { getAuthSessionSnapshot } from "@/global/auth/services/auth-session";
import { onEngineEvent } from "../../../desktop-rune/host/bridge";
import { phonePost, phoneRequest, PhoneRequestError } from "../native/app";

/** How long a link opened at launch waits for the saved sign-in to come back before saying to sign in. */
const SIGN_IN_WAIT_MS = 20_000;
const SIGN_IN_POLL_MS = 200;

/** Codes this run has taken, so a link that arrives twice (the web session and `open-url`) is redeemed once. */
const taken = new Set<string>();

/** Google's consent page for connecting an account to Stella (the URL `integrations.connectLink` and the chat's connect card open). */
export const isGoogleConnectUrl = (raw: string): boolean => {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.hostname !== "accounts.google.com") return false;
    const redirect = url.searchParams.get("redirect_uri");
    return Boolean(redirect && new URL(redirect).pathname === GOOGLE_OAUTH_CALLBACK_PATH);
  } catch {
    return false;
  }
};

const failed = (description: string) =>
  showToast({ key: "phone-google-claim", title: translateNow("cloudConnector.googleClaim.failed"), description, variant: "error" });

/** The account signed in on this phone; at launch, once its saved sign-in is back. Null when no one is signed in. */
const signedInAccount = async (): Promise<string | null> => {
  const until = Date.now() + SIGN_IN_WAIT_MS;
  for (;;) {
    const subject = readBackendAccountSubject();
    if (subject) return subject;
    const session = getAuthSessionSnapshot();
    if (session.status === "signed_out" && !session.isPending) return null;
    if (Date.now() >= until) return null;
    await new Promise((resolve) => setTimeout(resolve, SIGN_IN_POLL_MS));
  }
};

/** Redeems a connect code in the signed-in account and says how it went. */
export async function redeemConnectClaim(code: string): Promise<boolean> {
  if (taken.has(code)) return false;
  taken.add(code);
  const subject = await signedInAccount();
  const bound = subject ? accountBoundClient(subject) : null;
  if (!bound) {
    failed(translateNow("cloudConnector.googleClaim.signInFirst"));
    return false;
  }
  try {
    const { email } = await bound.newClient().call("integrations.finishConnect", { connectCode: code });
    showToast({
      key: "phone-google-claim",
      title: translateNow("cloudConnector.googleClaim.connected"),
      description: translateNow("cloudConnector.googleClaim.connectedBody", { email }),
      variant: "success",
    });
    return true;
  } catch (error) {
    const rejected = error instanceof BackendRequestError && error.code === "CONFLICT";
    const unreachable = !(error instanceof BackendRequestError) || error.retryable;
    console.warn(`[connect] Google's connect code wasn't redeemed (${error instanceof BackendRequestError ? error.code : "network"})`);
    failed(
      translateNow(
        rejected
          ? "cloudConnector.googleClaim.codeRejected"
          : unreachable
            ? "cloudConnector.googleClaim.checkConnection"
            : "cloudConnector.googleClaim.failedBody",
      ),
    );
    return false;
  }
}

/** A connect link that opened the app (a cold start, a browser, a tap): redeemed in the signed-in account. */
export function listenForConnectClaimLinks() {
  onEngineEvent("open-url", ({ url }) => {
    const code = typeof url === "string" ? parseConnectClaimLink(url) : null;
    if (code) void redeemConnectClaim(code);
  });
}

/**
 * Google's sign-in for connecting Gmail, Calendar and Drive, in the system's web sign-in: it closes
 * on the "Finish in Stella" page's link and the code is redeemed at once. Closing it does nothing;
 * a phone app without web sessions opens the page in the browser, and its link comes back as `open-url`.
 */
export async function connectGoogleInApp(url: string): Promise<void> {
  const android = __native.env.platform === "android";
  let returned: string;
  try {
    returned = (
      await phoneRequest<{ url: string }>("auth.webSession", {
        url,
        callbackScheme: android ? "stella-rune" : "stella",
        ...(android ? { callbackHost: "connect" } : {}),
      })
    ).url;
  } catch (error) {
    if (error instanceof PhoneRequestError && error.code === "canceled") return;
    phonePost({ cmd: "openURL", url });
    return;
  }
  const code = parseConnectClaimLink(returned);
  if (code) await redeemConnectClaim(code);
  else failed(translateNow("cloudConnector.googleClaim.failedBody"));
}