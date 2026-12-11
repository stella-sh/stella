import { getLocalLlmCredential } from "@stella/node-shared/storage/llm-credentials.js";
import {
  getLocalLlmOAuthApiKey,
  hasLocalLlmOAuthCredential,
} from "@stella/node-shared/storage/llm-oauth-credentials.js";

export type LocalLlmOAuthApiKeyAccessOptions = {
  forceRefresh?: boolean;
  refusedFingerprint?: string;
};

export type LocalLlmCredentialAccessBroker = {
  hasApiKey(provider: string): boolean;
  hasOAuth(provider: string): boolean;
  getApiKey(provider: string): Promise<string | null>;
  getOAuthApiKey(
    provider: string,
    options?: LocalLlmOAuthApiKeyAccessOptions,
  ): Promise<string | null>;
  getClaudeCodeConfig?(options?: ClaudeCodeConfigRequest): Promise<ClaudeCodeConfigAccess>;
  /** Asks the host again (throttled) after a miss, so a sign-in added outside this process counts on its first use. */
  relistOnMiss?(): Promise<void>;
};

export type ClaudeCodeConfigRequest = {
  recheck?: boolean;
  cached?: boolean;
  rejectedConfigDir?: string | null;
  retryRefused?: boolean;
};

export type ClaudeCodeConfigAccess = {
  configDir: string | null;
  email?: string;
  signedIn: boolean;
  unreachable?: "keychain";
  plan?: string;
  seatTier?: string;
};

let broker: LocalLlmCredentialAccessBroker | null = null;

const normalizeProvider = (provider: string) => provider.trim().toLowerCase();

// The broker as it stands after a re-list on a miss (which installs a fresh one), or null when there's none.
const brokerAfterMiss = async (
  has: (current: LocalLlmCredentialAccessBroker) => boolean,
): Promise<LocalLlmCredentialAccessBroker | null> => {
  const current = broker;
  if (!current) return null;
  if (has(current)) return current;
  await current.relistOnMiss?.();
  const next = broker as LocalLlmCredentialAccessBroker | null;
  return next && has(next) ? next : null;
};

export const setLocalLlmCredentialAccessBroker = (
  value: LocalLlmCredentialAccessBroker | null,
): void => {
  broker = value;
};

export const hasAccessibleLocalLlmApiKey = (
  stellaDataDirPath: string,
  provider: string,
): boolean => {
  const normalized = normalizeProvider(provider);
  return broker
    ? broker.hasApiKey(normalized)
    : Boolean(getLocalLlmCredential(stellaDataDirPath, normalized));
};

export const hasAccessibleLocalLlmOAuthCredential = (
  stellaDataDirPath: string,
  provider: string,
): boolean => {
  const normalized = normalizeProvider(provider);
  return broker
    ? broker.hasOAuth(normalized)
    : hasLocalLlmOAuthCredential(stellaDataDirPath, normalized);
};

export const getAccessibleLocalLlmApiKey = async (
  stellaDataDirPath: string,
  provider: string,
): Promise<string | null> => {
  const normalized = normalizeProvider(provider);
  if (!broker) return getLocalLlmCredential(stellaDataDirPath, normalized);
  const access = await brokerAfterMiss((current) => current.hasApiKey(normalized));
  return access ? await access.getApiKey(normalized) : null;
};

export const getClaudeCodeConfig = async (
  options?: ClaudeCodeConfigRequest,
): Promise<ClaudeCodeConfigAccess> => {
  const fallback: ClaudeCodeConfigAccess = { configDir: null, signedIn: true };
  if (!broker?.getClaudeCodeConfig) return fallback;
  try {
    return await broker.getClaudeCodeConfig(options);
  } catch {
    return fallback;
  }
};

export const getAccessibleLocalLlmOAuthApiKey = async (
  stellaDataDirPath: string,
  provider: string,
  options: LocalLlmOAuthApiKeyAccessOptions = {},
): Promise<string | null> => {
  const normalized = normalizeProvider(provider);
  if (!broker) {
    return await getLocalLlmOAuthApiKey(stellaDataDirPath, normalized, {
      ...options,
      resolve: async (...args) =>
        await (await import("./llm-oauth-providers.js")).resolveLlmOAuthApiKey(...args),
    });
  }
  const access = await brokerAfterMiss((current) => current.hasOAuth(normalized));
  return access ? await access.getOAuthApiKey(normalized, options) : null;
};
