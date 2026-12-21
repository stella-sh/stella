// Finishing a Google connection on the phone. Google's sign-in ends on the "Finish in Stella" page,
// which opens the app with a one-time code (`stella://connect?code=…`, `stella-rune://` on
// Android: contracts/backend/integrations.ts connectClaimLinkFor). The code is redeemed here with
// `integrations.finishConnect` in the account signed in on this phone, which is what keeps a
// forwarded link from attaching someone else's Google account. Sign-in opens in the system's web
// sign-in (`auth.webSession`), which closes itself on that link and hands it back; a link that opens
// the app any other way (from a cold start, or a browser) arrives as `open-url`. The code is never logged.

import { GOOGLE_OAUTH_CALLBACK_PATH, parseConnectClaimLink } from "@stella/contracts/backend/integrations";
import { BackendRequestError, type BackendClient } from "@stella/contracts/backend/client";
import { showToast } from "@/kit";
import { translateNow } from "@/shared/i18n";
import { accountBoundClient, backendClient, readBackendAccountSubject } from "@/platform/backend/backend-client";
import { getAuthSessionSnapshot } from "@/global/auth/services/auth-session";
import { onEngineEvent } from "../../../desktop-rune/host/bridge";
import { phonePost, phoneRequest, PhoneRequestError } from "../native/app";

/** How a Google connection ended: connected, closed before it finished, or failed (with its toast shown). */
export type GoogleConnectOutcome = "connected" | "closed" | "failed";

/** How long a link opened at launch waits for the saved sign-in to come back before saying to sign in. */
const SIGN_IN_WAIT_MS = 20_000;
const SIGN_IN_POLL_MS = 200;
/** A chat's connect card moved to "connecting" this recently is the one whose sign-in was just closed. */
const CARD_OPENED_WITHIN_MS = 2 * 60_000;

/** Codes being redeemed now, so a link that arrives twice at once (the web session and `open-url`) is redeemed once. */
const redeeming = new Set<string>();

const isGoogleService = (id: string) => id === "gmail" || (id.startsWith("google") && id !== "googleads");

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

const failed = (description: string): GoogleConnectOutcome => {
  showToast({ key: "phone-google-claim", title: translateNow("cloudConnector.googleClaim.failed"), description, variant: "error" });
  return "failed";
};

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

/** The Google services `email` reaches now (Gmail, Calendar, Drive…): what was ticked on Google's page. */
const grantedServices = async (client: BackendClient, email: string): Promise<string[] | null> => {
  try {
    const { connections } = await client.call("integrations.connections", {});
    return connections
      .filter((c) => c.accounts?.some((a) => a.connected && (a.email ?? a.id).toLowerCase() === email.toLowerCase()))
      .map((c) => c.id);
  } catch {
    return null;
  }
};

/**
 * Redeems a connect code in the signed-in account and says how it went. `service` is what the
 * person set out to connect (Gmail, from the Email page): Google lets them untick it, and then
 * the connection didn't give Stella what they asked for.
 */
export async function redeemConnectClaim(code: string, service?: string): Promise<GoogleConnectOutcome> {
  if (redeeming.has(code)) return "failed";
  redeeming.add(code);
  try {
    const subject = await signedInAccount();
    const bound = subject ? accountBoundClient(subject) : null;
    if (!bound) return failed(translateNow("cloudConnector.googleClaim.signInFirst"));
    const client = bound.newClient();
    let email: string;
    let services: string[] | undefined;
    try {
      ({ email, services } = await client.call("integrations.finishConnect", { connectCode: code }));
    } catch (error) {
      const rejected = error instanceof BackendRequestError && error.code === "CONFLICT";
      const unreachable = !(error instanceof BackendRequestError) || error.retryable;
      console.warn(`[connect] Google's connect code wasn't redeemed (${error instanceof BackendRequestError ? error.code : "network"})`);
      return failed(
        translateNow(
          rejected
            ? "cloudConnector.googleClaim.codeRejected"
            : unreachable
              ? "cloudConnector.googleClaim.checkConnection"
              : "cloudConnector.googleClaim.failedBody",
        ),
      );
    }
    // Older servers don't say what was granted: ask for the connections instead.
    const granted = services ?? (await grantedServices(client, email));
    if (granted && (granted.length === 0 || (service && !granted.includes(service)))) {
      console.warn(`[connect] Google connected without ${granted.length === 0 ? "any service" : service}`);
      return failed(translateNow(service === "gmail" && granted.length > 0 ? "cloudConnector.googleClaim.gmailNotAllowed" : "cloudConnector.googleClaim.nothingAllowed"));
    }
    showToast({
      key: "phone-google-claim",
      title: translateNow("cloudConnector.googleClaim.connected"),
      description: translateNow("cloudConnector.googleClaim.connectedBody", { email }),
      variant: "success",
    });
    return "connected";
  } finally {
    redeeming.delete(code);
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
 * Closing Google's sign-in from a chat's connect card: the card the sign-in was for is answered
 * "not now" (`connect.decide`, as its own Cancel does), so the chat goes on at once rather than
 * waiting for a sign-in that isn't coming.
 */
async function declineOpenedCards(openedAt: number): Promise<void> {
  try {
    const pending = await backendClient.read("connect.pending", {}, { timeoutMs: 10_000 });
    for (const request of pending) {
      if (request.state !== "connecting" || !isGoogleService(request.integrationId)) continue;
      if (Math.abs(openedAt - request.updatedAt) > CARD_OPENED_WITHIN_MS) continue;
      await backendClient
        .call("connect.decide", {
          requestId: request.requestId,
          expectedRevision: request.revision,
          decisionRequestId: `phone-closed-${request.requestId}-${request.revision}`,
          decision: "decline",
        })
        .catch(() => undefined);
    }
  } catch {
    // The card stays as it was, with its own Cancel.
  }
}

/**
 * Google's sign-in for connecting Gmail, Calendar and Drive, in the system's web sign-in: it closes
 * on the "Finish in Stella" page's link and the code is redeemed at once. `service` is what the
 * caller is connecting, when it knows. A phone app without web sessions opens the page in the
 * browser, and its link comes back as `open-url`.
 */
export async function connectGoogleInApp(url: string, options: { service?: string; fromChatCard?: boolean } = {}): Promise<GoogleConnectOutcome> {
  const android = __native.env.platform === "android";
  const openedAt = Date.now();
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
    if (error instanceof PhoneRequestError && error.code === "canceled") {
      if (options.fromChatCard) void declineOpenedCards(openedAt);
      return "closed";
    }
    if (error instanceof PhoneRequestError && error.code === "unsupported") {
      phonePost({ cmd: "openURL", url });
      return "closed";
    }
    return failed(translateNow("cloudConnector.googleClaim.failedBody"));
  }
  const code = parseConnectClaimLink(returned);
  if (!code) return failed(translateNow("cloudConnector.googleClaim.failedBody"));
  return await redeemConnectClaim(code, options.service);
}