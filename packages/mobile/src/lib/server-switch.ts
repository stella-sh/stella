import { DevSettings, Platform } from "react-native";
import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import * as Linking from "expo-linking";
import type {
  PairingClaimRequest,
  PairingClaimResponse,
  PairingLink,
  ServerDiscovery,
} from "@stella/contracts/self-host";
import {
  PAIRING_CLAIM_TRIES,
  PAIRING_IN_PROGRESS_CODE,
  pairingClaimRetryDelayMs,
  parseServerDiscovery,
} from "@stella/contracts/self-host";
import { REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { env } from "../config/env";
import { fetchWithinDeadline } from "./cloud-request";
import { MOBILE_SESSION_TOKEN_KEY } from "./native-auth-client";
import { setItemForServerAsync } from "./secure-store";
import {
  HOSTED_SERVER_ID,
  launchServer,
  readSelfHostedServers,
  removeSelfHostedServer,
  serverIdForOrigin,
  setActiveServerId,
  upsertSelfHostedServer,
} from "./server-registry";
import { markOnboardingSeen } from "./onboarding";
import { clearAccountChatData } from "./chat-account-cleanup";
import { tearDownPushNotifications } from "./notifications";
import { withdrawSavedValuesDevice } from "./saved-values";

const PUSH_TEARDOWN_BUDGET_MS = 4_000;

const leaveActiveServer = async (): Promise<void> => {
  await Promise.race([
    tearDownPushNotifications().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, PUSH_TEARDOWN_BUDGET_MS)),
  ]);
  await clearAccountChatData().catch(() => undefined);
};

export const reloadApp = async (): Promise<void> => {
  // Release builds restart through expo-updates. In development builds it is
  // disabled and its reload resolves without restarting, so use the dev one.
  if (!__DEV__) {
    try {
      const Updates = await import("expo-updates");
      if (Updates.isEnabled) {
        await Updates.reloadAsync();
        return;
      }
    } catch {}
  }
  DevSettings.reload();
};

export const switchToServer = async (serverId: string): Promise<void> => {
  if (serverId === launchServer.id) return;
  await leaveActiveServer();
  setActiveServerId(serverId);
  await reloadApp();
};

export const removeServer = async (serverId: string): Promise<void> => {
  const wasActive = serverId === launchServer.id;
  if (wasActive) await withdrawSavedValuesDevice();
  await removeSelfHostedServer(serverId);
  if (wasActive) {
    await leaveActiveServer();
    setActiveServerId(HOSTED_SERVER_ID);
    await reloadApp();
  }
};

export class PairingError extends Error {
  constructor(
    readonly reason:
      | "expired"
      | "invalid"
      | "too_many_attempts"
      | "rate_limited"
      | "unreachable"
      | "server",
    message?: string,
  ) {
    super(message ?? reason);
  }
}

const deviceName = (): string =>
  Device.deviceName?.trim() ||
  Device.modelName?.trim() ||
  (Platform.OS === "ios" ? "iPhone" : "Android phone");

const readClaimError = (status: number, body: unknown): PairingError => {
  const code =
    body && typeof body === "object"
      ? String(
          (body as { code?: unknown; error?: unknown }).code ??
            (body as { error?: unknown }).error ??
            "",
        ).toLowerCase()
      : "";
  if (status === 429 || code.includes("rate")) return new PairingError("rate_limited");
  if (code.includes("attempt")) return new PairingError("too_many_attempts");
  if (status === 410 || code.includes("expired") || code.includes("claimed") || code.includes("canceled")) {
    return new PairingError("expired");
  }
  if (status === 400 || status === 401 || status === 403 || status === 404) {
    return new PairingError("invalid");
  }
  return new PairingError("server");
};

const CLAIM_PROOF_KEEP_MS = 15 * 60_000;
// One proof per pairing code, kept across tries and across screens: the server gives the same
// session again only to the device that shows the proof it first claimed with.
const claimProofs = new Map<string, { proof: string; at: number }>();

const claimProof = (pairingId: string): string => {
  const now = Date.now();
  for (const [id, entry] of claimProofs) {
    if (now - entry.at > CLAIM_PROOF_KEEP_MS) claimProofs.delete(id);
  }
  const existing = claimProofs.get(pairingId);
  if (existing) return existing.proof;
  let binary = "";
  for (const byte of Crypto.getRandomBytes(32)) binary += String.fromCharCode(byte);
  const proof = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  claimProofs.set(pairingId, { proof, at: now });
  return proof;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const claimPairing = async (link: PairingLink): Promise<Partial<PairingClaimResponse> | null> => {
  const request: PairingClaimRequest = {
    pairingId: link.pairingId,
    secret: link.secret,
    deviceName: deviceName(),
    platform: Platform.OS === "ios" ? "ios" : "android",
    proof: claimProof(link.pairingId),
  };
  let lastError = new PairingError("unreachable");
  for (let index = 0; index < PAIRING_CLAIM_TRIES; index += 1) {
    if (index > 0) await sleep(pairingClaimRetryDelayMs(index - 1));
    let response: Response;
    try {
      response = await fetchWithinDeadline(
        `${link.server}/api/auth/device-pairing/claim`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "expo-origin": Linking.createURL("", { scheme: env.mobileScheme }),
          },
          body: JSON.stringify(request),
        },
        { label: "Pairing with your server", timeoutMs: REQUEST_BUDGET_MS.call },
      );
    } catch {
      lastError = new PairingError("unreachable");
      continue;
    }
    const body = (await response.json().catch(() => null)) as
      | (Partial<PairingClaimResponse> & { code?: unknown })
      | null;
    if (response.ok) return body;
    if (response.status >= 500 || body?.code === PAIRING_IN_PROGRESS_CODE) {
      lastError = new PairingError("server");
      continue;
    }
    throw readClaimError(response.status, body);
  }
  throw lastError;
};

export const claimPairingAndSwitch = async (
  link: PairingLink,
  discovery: ServerDiscovery,
): Promise<void> => {
  const body = await claimPairing(link);
  const sessionToken =
    typeof body?.sessionToken === "string" ? body.sessionToken.trim() : "";
  if (!sessionToken) throw new PairingError("server");

  const confirmed = parseServerDiscovery(body?.server) ?? discovery;
  const known = readSelfHostedServers().some(
    (server) => server.id === serverIdForOrigin(link.server),
  );
  let entry: ReturnType<typeof upsertSelfHostedServer>;
  try {
    entry = upsertSelfHostedServer(confirmed, link.server);
    await setItemForServerAsync(entry.id, MOBILE_SESSION_TOKEN_KEY, sessionToken);
  } catch {
    // Leave no half-saved server behind; the kept proof fetches the same session on the next try.
    if (!known) await removeSelfHostedServer(serverIdForOrigin(link.server)).catch(() => undefined);
    throw new PairingError("server");
  }
  claimProofs.delete(link.pairingId);
  await markOnboardingSeen().catch(() => undefined);
  await leaveActiveServer();
  setActiveServerId(entry.id);
  await reloadApp();
};
