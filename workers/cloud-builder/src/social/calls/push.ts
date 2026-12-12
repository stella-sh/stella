// Phone calls cannot use Expo's notification transport: only genuine incoming calls
// go to PushKit. Cancellations are ordinary silent pushes, never more VoIP pushes.
import { importPKCS8, SignJWT } from "jose";
import { backendUrl, configured, testAccountsEnabled } from "../../auth/config.js";
import { sha256Hex } from "../../hash.js";
import { ownerModeEnabled } from "../../selfhost/owner-mode.js";
import { callsConfigured } from "./hub-calls.js";
import type { CallAddress } from "./mobile.js";

const APNS = "CALL_PUSH_APNS_JSON";
const FCM = "CALL_PUSH_FCM_SERVICE_ACCOUNT_JSON";
const TEST_DEVICES = "CALL_PUSH_TEST_DEVICES_SHA256";
const OAUTH_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TIMEOUT = 5_000;

type PushData = {
  kind: "social-ring" | "social-ring-end";
  callId: string;
  conversationId: string;
  title: string;
  until: string;
  deviceId: string;
};

type Outcome = "sent" | "disabled" | "unregistered" | "failed" | "stale";

// Never let inherited dev/Preview credentials or a caller-supplied bundle id select a
// live destination. A device proof needs BOTH an isolated test account AND an operator-
// pinned digest of the two native tokens. There is no override of the provider URLs.
const destination = (env: Cloudflare.Env) => {
  if (!callsConfigured(env) || ownerModeEnabled(env)) return null;
  const url = backendUrl(env);
  if (configured(env, "TELEMETRY_ENVIRONMENT") === "production" && !testAccountsEnabled(env) &&
      url === "https://stella-v2-cloud-builder-prod.fromyou.workers.dev") return "store";
  if (testAccountsEnabled(env) && configured(env, TEST_DEVICES) &&
      url === "https://messaging-stella-v2-cloud-builder-preview.fromyou.workers.dev") return "proof";
  return null;
};

export const callPushConfigured = (env: Cloudflare.Env): boolean =>
  !!destination(env) && !!(configured(env, APNS) || configured(env, FCM));

const permitted = async (env: Cloudflare.Env, address: CallAddress, test: boolean) => {
  const target = destination(env);
  if (target === "store") {
    return !test && !address.development && address.appId === (address.platform === "ios" ? "com.stella.mobile" : "com.fromyou.stella");
  }
  if (target !== "proof" || !test || (address.platform === "ios" && !address.development)) return false;
  const digest = await sha256Hex(JSON.stringify([address.token, address.apnsToken ?? ""]));
  return configured(env, TEST_DEVICES)?.split(",").some((pin) => pin.trim() === digest) === true;
};

type Bearer = { credentials: string; token: string; expires: number };
// Store only completed values, not fetch promises (Workers cannot share in-flight I/O).
let apple: Bearer | undefined;
let google: Bearer | undefined;

const appleBearer = async (credentials: string) => {
  if (apple?.credentials === credentials && apple.expires > Date.now()) return apple.token;
  const { keyId, teamId, privateKey } = JSON.parse(credentials) as { keyId: string; teamId: string; privateKey: string };
  if (!keyId || !teamId || !privateKey) throw new Error("APNs credentials incomplete");
  const key = await importPKCS8(privateKey, "ES256");
  const token = await new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: keyId }).setIssuer(teamId).setIssuedAt().sign(key);
  apple = { credentials, token, expires: Date.now() + 45 * 60_000 };
  return token;
};

const googleBearer = async (credentials: string) => {
  if (google?.credentials === credentials && google.expires > Date.now()) return google.token;
  const account = JSON.parse(credentials) as { client_email: string; private_key: string };
  const key = await importPKCS8(account.private_key, "RS256");
  const assertion = await new SignJWT({ scope: SCOPE }).setProtectedHeader({ alg: "RS256" })
    .setIssuer(account.client_email).setAudience(OAUTH_URL).setIssuedAt().setExpirationTime("1h").sign(key);
  const response = await fetch(OAUTH_URL, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  const result = await response.json() as { access_token?: string; expires_in?: number };
  if (!response.ok || !result.access_token) throw new Error("FCM authorization failed");
  google = { credentials, token: result.access_token, expires: Date.now() + ((result.expires_in ?? 3600) - 120) * 1000 };
  return google.token;
};

const sendApple = async (address: CallAddress, data: PushData, credentials: string, current: () => Promise<boolean>): Promise<Outcome> => {
  const ring = data.kind === "social-ring";
  const device = ring ? address.token : address.apnsToken;
  if (!device) return "disabled";
  const bearer = await appleBearer(credentials);
  const host = address.development ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  if (!await current()) return "stale";
  const response = await fetch(`https://${host}/3/device/${device}`, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT),
    headers: {
      authorization: `bearer ${bearer}`,
      "content-type": "application/json",
      "apns-topic": ring ? `${address.appId}.voip` : address.appId,
      "apns-push-type": ring ? "voip" : "background",
      "apns-priority": ring ? "10" : "5",
      "apns-expiration": "0",
    },
    body: JSON.stringify({ ...data, aps: ring ? {} : { "content-available": 1 } }),
  });
  if (response.ok) return "sent";
  const error = await response.json().catch(() => null) as { reason?: string } | null;
  if (error?.reason === "ExpiredProviderToken") apple = undefined;
  // A dead ordinary APNs token doesn't invalidate the PushKit registration.
  return ring && response.status === 410 && error?.reason === "Unregistered" ? "unregistered" : "failed";
};

const sendAndroid = async (address: CallAddress, data: PushData, credentials: string, current: () => Promise<boolean>): Promise<Outcome> => {
  const { project_id: project } = JSON.parse(credentials) as { project_id: string };
  if (!project || !/^[a-z0-9-]+$/u.test(project)) return "failed";
  const bearer = await googleBearer(credentials);
  if (!await current()) return "stale";
  const ttl = data.kind === "social-ring" ? Math.max(0, Math.floor((Number(data.until) - Date.now()) / 1000)) : 30;
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${project}/messages:send`, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT),
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify({ message: {
      token: address.token, data,
      android: { priority: "HIGH", ttl: `${ttl}s`, collapse_key: data.callId, restricted_package_name: address.appId },
    } }),
  });
  const result = await response.json().catch(() => null) as { error?: { details?: { errorCode?: string }[] } } | null;
  if (response.ok) return "sent";
  if (response.status === 401) google = undefined;
  return result?.error?.details?.some((detail) => detail.errorCode === "UNREGISTERED") ? "unregistered" : "failed";
};

export const sendCallPush = async (
  env: Cloudflare.Env, address: CallAddress, test: boolean, data: Omit<PushData, "deviceId">, current: () => Promise<boolean>,
): Promise<Outcome> => {
  try {
    const ios = address.platform === "ios";
    const credentials = configured(env, ios ? APNS : FCM);
    if (!credentials || !await permitted(env, address, test)) return "disabled";
    return await (ios ? sendApple : sendAndroid)(address, { ...data, deviceId: address.deviceId }, credentials, current);
  } catch {
    // APNs includes its token in the request URL. Never propagate a fetch error to job logs.
    return "failed";
  }
};
