/// <reference path="../../js/natives.d.ts" />
// packages/mobile's lib/server-switch and server-features' discovery fetch: moving the app to
// another server (leave this one's notifications and cached chats, then start the JS again on
// the other, `app.reload`), forgetting a server, and pairing with a new one from its code.

import {
  parseServerDiscovery,
  SELF_HOST_DISCOVERY_PATH,
  serverCompatibility,
  type PairingClaimRequest,
  type PairingClaimResponse,
  type PairingLink,
  type ServerCompatibility,
  type ServerDiscovery,
} from "@stella/contracts/self-host";
import { BROWSER_SESSION_TOKEN_KEY } from "@/global/auth/services/auth-storage";
import { render } from "../../../desktop-rune/host/reconciler";
import { HOSTED_SERVER_ID, launchServer, removeSelfHostedServer, setActiveServerId, storageScopeFor, storeSessionTokenFor, upsertSelfHostedServer } from "../../js/servers";
import { tearDownPush } from "../native/push";
import { forgetDiagnosticsOwner } from "../../js/diagnostics";
import { forgetConversationCache } from "../../js/conversation-cache";
import { forgetAccountFiles } from "./account-files";
import { SAVED_VALUES_ITEMS, phoneName } from "../saved-values/device";
import { withdrawSavedValuesDevice } from "../saved-values/saved-values";

const PUSH_TEARDOWN_BUDGET_MS = 4_000;
const CLAIM_TIMEOUT_MS = 30_000;
/** Long enough for the empty tree's commit to reach the engine ahead of the reload. */
const UNMOUNT_SETTLE_MS = 120;

const within = <T>(promise: Promise<T>, ms: number) => Promise.race([promise, new Promise<void>((done) => setTimeout(done, ms))]);

const fetchWithin = async (url: string, init: RequestInit, timeoutMs: number): Promise<Response> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

/** packages/mobile's clearAccountChatData and tearDownPushNotifications: nothing of this server's account stays behind. */
const leaveActiveServer = async (): Promise<void> => {
  await within(tearDownPush().catch(() => undefined), PUSH_TEARDOWN_BUDGET_MS);
  forgetConversationCache();
  forgetAccountFiles();
};

/**
 * Before signing out or deleting the account (packages/mobile's SettingsContent sign-out): off the
 * account's saved-logins roster with its keys gone, so other devices stop sealing logins to it;
 * its push token dropped; its chats off the phone. Each step has its own time budget, and all of
 * them run while the session still works.
 */
export const leaveAccount = async (): Promise<void> => {
  await withdrawSavedValuesDevice().catch(() => undefined);
  await leaveActiveServer();
};

/** Starts the app's JS again, on whichever server is now active: the tree first leaves the screen, then the engine runs a new bundle. */
export const reloadApp = async (): Promise<void> => {
  forgetDiagnosticsOwner();
  render(null);
  await new Promise((done) => setTimeout(done, UNMOUNT_SETTLE_MS));
  __native.post(JSON.stringify({ cmd: "app.reload" }));
};

export const switchToServer = async (serverId: string): Promise<void> => {
  if (serverId === launchServer.id) return;
  await leaveActiveServer();
  setActiveServerId(serverId);
  await reloadApp();
};

export const removeServer = async (serverId: string): Promise<void> => {
  if (serverId === HOSTED_SERVER_ID) return;
  const wasActive = serverId === launchServer.id;
  if (wasActive) await withdrawSavedValuesDevice();
  const scope = storageScopeFor(serverId);
  if (scope) for (const item of SAVED_VALUES_ITEMS) __native.secureRemove?.(`${scope}${item}`);
  removeSelfHostedServer(serverId);
  if (wasActive) {
    await leaveActiveServer();
    setActiveServerId(HOSTED_SERVER_ID);
    await reloadApp();
  }
};

export class DiscoveryError extends Error {
  constructor(readonly reason: "unreachable" | "not_stella") {
    super(reason);
  }
}

export const fetchServerDiscovery = async (origin: string, timeoutMs = 10_000): Promise<ServerDiscovery> => {
  let response: Response;
  try {
    response = await fetchWithin(`${origin}${SELF_HOST_DISCOVERY_PATH}`, { headers: { accept: "application/json" } }, timeoutMs);
  } catch {
    throw new DiscoveryError("unreachable");
  }
  if (!response.ok) throw new DiscoveryError(response.status >= 500 ? "unreachable" : "not_stella");
  const parsed = parseServerDiscovery(await response.json().catch(() => null));
  if (!parsed) throw new DiscoveryError("not_stella");
  return parsed;
};

/** The app's own release date isn't known on the phone; a server is checked against today, as an RN build without an update is. */
export const compatibilityOf = (server: ServerDiscovery): ServerCompatibility => serverCompatibility(server, null);

export class PairingError extends Error {
  constructor(readonly reason: "expired" | "invalid" | "too_many_attempts" | "rate_limited" | "unreachable" | "server") {
    super(reason);
  }
}

const readClaimError = (status: number, body: unknown): PairingError => {
  const record = body && typeof body === "object" ? (body as { code?: unknown; error?: unknown }) : null;
  const code = String(record?.code ?? record?.error ?? "").toLowerCase();
  if (status === 429 || code.includes("rate")) return new PairingError("rate_limited");
  if (code.includes("attempt")) return new PairingError("too_many_attempts");
  if (status === 410 || code.includes("expired") || code.includes("claimed") || code.includes("canceled")) return new PairingError("expired");
  if (status === 400 || status === 401 || status === 403 || status === 404) return new PairingError("invalid");
  return new PairingError("server");
};

/** Claims the pairing code, keeps the server and its session, and moves the app onto it. */
export const claimPairingAndSwitch = async (link: PairingLink, discovery: ServerDiscovery): Promise<void> => {
  const request: PairingClaimRequest = { pairingId: link.pairingId, secret: link.secret, deviceName: phoneName(), platform: "ios" };
  let response: Response;
  try {
    response = await fetchWithin(
      `${link.server}/api/auth/device-pairing/claim`,
      { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(request) },
      CLAIM_TIMEOUT_MS,
    );
  } catch {
    throw new PairingError("unreachable");
  }
  const body = (await response.json().catch(() => null)) as Partial<PairingClaimResponse> | null;
  if (!response.ok) throw readClaimError(response.status, body);
  const sessionToken = typeof body?.sessionToken === "string" ? body.sessionToken.trim() : "";
  if (!sessionToken) throw new PairingError("server");

  const confirmed = parseServerDiscovery(body?.server) ?? discovery;
  const entry = upsertSelfHostedServer(confirmed, link.server);
  storeSessionTokenFor(entry.id, BROWSER_SESSION_TOKEN_KEY, sessionToken);
  await leaveActiveServer();
  setActiveServerId(entry.id);
  await reloadApp();
};
