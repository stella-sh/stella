import crypto, { generateKeyPairSync } from "node:crypto";
import path from "node:path";
import { effectiveClaudeConfigDir, readClaudeLogin, readClaudeOAuthAccount } from "@stella/node-shared/integrations/claude-login-store.js";
import {
  deviceSignerForIdentity,
  signDeviceInputWith,
  type DeviceIdentity,
} from "@stella/node-shared/home/device.js";
import {
  getLocalLlmCredential,
  listLocalLlmCredentials,
} from "@stella/node-shared/storage/llm-credentials.js";
import {
  getLocalLlmOAuthApiKey,
  listLocalLlmOAuthCredentials,
} from "@stella/node-shared/storage/llm-oauth-credentials.js";
import {
  getChatGptAccessToken,
  activeChatGptPlanType,
  hasUsableChatGptProfile,
} from "@stella/node-shared/storage/chatgpt-profiles.js";
import {
  resolveRuntimeStatePath,
  resolveStellaAppDir,
} from "@stella/node-shared/home/stella-paths.js";

export type HeadlessAuthInput = {
  authToken?: string | null;
  credentialsDataDir?: string;
};

export type HeadlessHostPaths = {
  stellaAppDir: string;
  stellaDataDirPath: string;
  stellaWorkspacePath: string;
};

export const resolveHeadlessHostPaths = (options?: {
  stellaAppDir?: string;
  stellaDataDirPath?: string;
}): HeadlessHostPaths => {
  const stellaAppDir = resolveStellaAppDir(undefined, options?.stellaAppDir);
  const stellaDataDirPath = resolveRuntimeStatePath(
    undefined,
    stellaAppDir,
    options?.stellaDataDirPath,
  );
  return {
    stellaAppDir,
    stellaDataDirPath,
    stellaWorkspacePath: path.join(stellaDataDirPath, "workspace"),
  };
};

const createEphemeralDeviceIdentity = (): DeviceIdentity => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    deviceId: `headless-${crypto.randomUUID()}`,
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    privateKey: privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64"),
    pqSeed: crypto.randomBytes(32).toString("base64"),
  };
};

export const createHeadlessHostHandlers = (
  paths: HeadlessHostPaths,
  auth: HeadlessAuthInput = {},
) => {
  const identity = createEphemeralDeviceIdentity();
  const signer = deviceSignerForIdentity(identity);
  const publicIdentity = () => ({
    deviceId: identity.deviceId,
    publicKey: identity.publicKey,
  });
  return {
    getDeviceIdentity: async () => publicIdentity(),
    signDeviceInput: async (input: string, options?: { hybrid?: boolean }) =>
      await signDeviceInputWith(signer, input, options),
    requestRuntimeAuthRefresh: async () => {
      const token = auth.authToken?.trim() || null;
      return token
        ? { authenticated: true as const, token, hasConnectedAccount: false }
        : {
            authenticated: false as const,
            token: null,
            hasConnectedAccount: false,
            reason: "signed_out" as const,
          };
    },
    requestLlmCredentials: async (request: {
      operation: string;
      kind?: "api-key" | "oauth-api-key";
      provider?: string;
      forceRefresh?: boolean;
      refusedFingerprint?: string;
    }) => {
      const logins = auth.credentialsDataDir ?? paths.stellaDataDirPath;
      if (request.operation === "list") {
        return {
          ok: true as const,
          apiKeyProviders: listLocalLlmCredentials(logins).map(
            ({ provider }) => provider,
          ),
          oauthProviders: [
            ...listLocalLlmOAuthCredentials(logins).map(
              ({ provider }) => provider,
            ),
            ...(hasUsableChatGptProfile(logins) ? ["chatgpt"] : []),
          ],
          chatGptPlanType: await activeChatGptPlanType(logins).catch(() => undefined),
        };
      }
      if (request.operation === "claude-config") {
        // Repair and headless tasks run on this config too; don't drop its billing policy at the broker.
        const configDir = effectiveClaudeConfigDir(null);
        const stored = await readClaudeLogin(configDir).catch(() => null);
        if (!stored) return { ok: true as const, configDir, signedIn: true };
        const plan = stored.oauth.subscriptionType;
        return { ok: true as const, configDir, signedIn: true, ...(typeof plan === "string" ? { plan } : {}), ...readClaudeOAuthAccount(configDir) };
      }
      try {
        const value =
          request.kind === "api-key"
            ? getLocalLlmCredential(logins, request.provider ?? "")
            : request.provider === "chatgpt"
              ? await getChatGptAccessToken(logins, {
                  forceRefresh: request.forceRefresh === true,
                  refusedFingerprint: request.refusedFingerprint,
                })
              : await getLocalLlmOAuthApiKey(
                logins,
                request.provider ?? "",
                {
                  forceRefresh: request.forceRefresh === true,
                  resolve: async (...args) =>
                    await (
                      await import("../kernel/storage/llm-oauth-providers.js")
                    ).resolveLlmOAuthApiKey(...args),
                },
              );
        return { ok: true as const, value };
      } catch {
        return { ok: true as const, value: null };
      }
    },
    askUser: async () => {
      throw new Error("Headless host has no UI to ask the user anything.");
    },
    requestSecureInput: async () => {
      throw new Error("Headless host has no UI to collect secure input.");
    },
    useSecureValue: async () => {
      throw new Error("Headless host has no secure value store.");
    },
    displayUpdate: () => {},
    showNotification: async () => {},
  };
};
