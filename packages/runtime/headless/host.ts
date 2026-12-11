import crypto, { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  deviceSignerForIdentity,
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
  hasUsableChatGptProfile,
} from "@stella/node-shared/storage/chatgpt-profiles.js";
import {
  resolveRuntimeStatePath,
  resolveStellaAppDir,
} from "@stella/node-shared/home/stella-paths.js";

export type HeadlessAuthInput = {
  authToken?: string | null;
  /**
   * Where the saved logins live when it isn't the run's own data dir (Repair runs on a private
   * one): reads come from there, and a renewed login is written back there, so a rotated refresh
   * token is never left only in a copy.
   */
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
    signDeviceInput: async (input: string) => ({
      alg: signer.alg,
      rawPublicKey: Array.from(signer.rawPublicKey),
      signature: await signer.sign(input),
    }),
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
    }) => {
      const logins = auth.credentialsDataDir ?? paths.stellaDataDirPath;
      // Read only when saved: reading a missing profiles file writes a fresh one.
      const savedChatGpt = () =>
        existsSync(path.join(logins, "chatgpt_profiles.json"));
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
            ...(savedChatGpt() && hasUsableChatGptProfile(logins)
              ? ["chatgpt"]
              : []),
          ],
        };
      }
      if (request.operation === "claude-config") {
        return { ok: true as const, configDir: null, signedIn: true };
      }
      try {
        const value =
          request.kind === "api-key"
            ? getLocalLlmCredential(logins, request.provider ?? "")
            : request.provider === "chatgpt"
              ? savedChatGpt()
                ? await getChatGptAccessToken(logins, {
                    forceRefresh: request.forceRefresh === true,
                  })
                : null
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
