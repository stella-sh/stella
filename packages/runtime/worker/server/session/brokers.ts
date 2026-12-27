import {
  METHOD_NAMES,
  type HostLlmCredentialsRequest,
  type HostLlmCredentialsResult,
} from "@stella/contracts/protocol";
import { setLocalLlmCredentialAccessBroker } from "../../../kernel/storage/local-llm-credential-access.js";
import { isLentAi, lentLlmCredentials } from "../../../kernel/lent-ai.js";
import { steadyNow } from "@stella/contracts/server-clock";
import type * as HostBus from "../host-bus.js";
import type { SessionFinalizer } from "./storage.js";

export interface Interface {
  readonly refreshLocalLlmCredentialAccess: () => Promise<void>;
}

let activeLlmBrokerOwner: symbol | null = null;

// A provider missing from the last list may have been added since by something that doesn't tell the worker (another
// process writing the sign-in files, a login arriving from another computer): ask again, at most this often.
const MISS_RELIST_MS = 5_000;

export const make = async (args: {
  hostBus: HostBus.Interface;
  addFinalizer: (finalizer: SessionFinalizer) => void;
}): Promise<Interface> => {
  const { hostBus, addFinalizer } = args;
  const owner = Symbol("local-llm-credential-broker");

  const requestHostLlmCredentials = async (
    request: HostLlmCredentialsRequest,
  ): Promise<HostLlmCredentialsResult> =>
    isLentAi()
      ? await lentLlmCredentials(request)
      : await hostBus.request(METHOD_NAMES.HOST_LLM_CREDENTIALS_REQUEST, request, {
          retryOnDisconnect: true,
        });

  let listedAt = 0;
  let relisting: Promise<void> | null = null;
  const relistOnMiss = (): Promise<void> => {
    if (relisting) return relisting;
    if (steadyNow() - listedAt < MISS_RELIST_MS) return Promise.resolve();
    listedAt = steadyNow();
    relisting = listCredentials({ claim: false })
      .catch(() => undefined)
      .finally(() => {
        relisting = null;
      });
    return relisting;
  };

  const listCredentials = async (options: { claim: boolean }): Promise<void> => {
    const result = await requestHostLlmCredentials({ operation: "list" });
    if (
      !result.ok ||
      !("apiKeyProviders" in result) ||
      !("oauthProviders" in result)
    ) {
      throw new Error(
        `Desktop credential storage is unavailable: ${result.ok ? "invalid_response" : result.reason}`,
      );
    }
    const apiKeyProviders = new Set(
      result.apiKeyProviders.map((provider) => provider.trim().toLowerCase()),
    );
    const oauthProviders = new Set(
      result.oauthProviders.map((provider) => provider.trim().toLowerCase()),
    );
    listedAt = steadyNow();
    // Only a session's own refresh takes the broker over; a re-list on a miss never takes it back from a newer session.
    if (!options.claim && activeLlmBrokerOwner !== owner) return;
    activeLlmBrokerOwner = owner;
    const has = (providers: Set<string>, provider: string): boolean => {
      if (providers.has(provider)) return true;
      void relistOnMiss();
      return false;
    };
    setLocalLlmCredentialAccessBroker({
      hasApiKey: (provider) => has(apiKeyProviders, provider),
      hasOAuth: (provider) => has(oauthProviders, provider),
      relistOnMiss,
      getApiKey: async (provider) => {
        const value = await requestHostLlmCredentials({
          operation: "get",
          kind: "api-key",
          provider,
        });
        return value.ok && "value" in value ? value.value : null;
      },
      getOAuthApiKey: async (provider, options) => {
        const value = await requestHostLlmCredentials({
          operation: "get",
          kind: "oauth-api-key",
          provider,
          ...(options?.forceRefresh || options?.refusedFingerprint ? { forceRefresh: options.forceRefresh, refusedFingerprint: options.refusedFingerprint } : {}),
        });
        return value.ok && "value" in value ? value.value : null;
      },
      getClaudeCodeConfig: async (options) => {
        const result = await requestHostLlmCredentials({
          operation: "claude-config",
          ...(options?.recheck ? { recheck: true } : {}),
          ...(options?.cached ? { cached: true } : {}),
          ...(options?.rejectedConfigDir !== undefined
            ? { rejectedConfigDir: options.rejectedConfigDir }
            : {}),
          ...(options?.retryRefused ? { retryRefused: true } : {}),
        });
        if (!result.ok || !("signedIn" in result)) {
          return { configDir: null, signedIn: true };
        }
        return {
          configDir: result.configDir,
          ...(result.email ? { email: result.email } : {}),
          signedIn: result.signedIn,
          ...(result.unreachable ? { unreachable: result.unreachable } : {}),
          ...(result.plan ? { plan: result.plan } : {}),
          ...(result.seatTier ? { seatTier: result.seatTier } : {}),
        };
      },
    });
  };

  const refreshLocalLlmCredentialAccess = (): Promise<void> => listCredentials({ claim: true });

  addFinalizer(() => {
    if (activeLlmBrokerOwner === owner) {
      activeLlmBrokerOwner = null;
      setLocalLlmCredentialAccessBroker(null);
    }
  });

  await refreshLocalLlmCredentialAccess();

  return { refreshLocalLlmCredentialAccess };
};
