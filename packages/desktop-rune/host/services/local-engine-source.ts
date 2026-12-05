// This computer's models for its own store (owner-store `localEngines`): the account's model choice
// (`CloudExecutionSelection`) read from and written to the model in its preferences, with the same
// mapping a signed-in computer uses to follow the account's choice; and what it can run (its engine
// sign-ins, providers and their models), read as its own pickers read them, from its sign-ins and
// its runtime's model catalog.

import { watch } from "node:fs";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { AntigravityStatus } from "@stella/contracts/antigravity";
import type { ProviderModel } from "@stella/contracts/backend/providers";
import { listChatGptModels } from "@stella/contracts/chatgpt-siwc-flows";
import { antigravityModelOptions } from "@stella/contracts/engine-model-catalog";
import { claudeFableUsesCredits, claudeModelsOffered, type ClaudeLoginPlan } from "@stella/contracts/claude-plan";
import { expandRuntimeModelCatalogModels, type RuntimeModelCatalogSnapshot } from "@stella/contracts/model-catalog";
import { getLocalModelPreferences, updateLocalModelPreferences, type LocalModelPreferencesSnapshot } from "@stella/node-shared/preferences/local-preferences";
import { getChatGptAccessToken, hasUsableChatGptProfile } from "@stella/node-shared/storage/chatgpt-profiles";
import { getLocalLlmCredential, listLocalLlmCredentials } from "@stella/node-shared/storage/llm-credentials";
import { listLocalLlmOAuthCredentials } from "@stella/node-shared/storage/llm-oauth-credentials";
import type { EngineModel, LocalEngineSource, LocalModelOffer } from "@stella/owner-store/domains/local-engines";
import { cloudExecutionFromLocal, localPatchForCloudExecution } from "@/features/cloud/cloud-model-selection-mirror";
import { mainContext } from "./main-context";
import { connectedRunner } from "./stella-runner";

const PREFERENCES_FILE = "preferences.json";
const RUNTIME_WAIT_MS = 20_000;
/** Providers that are engines (Stella's own, the ChatGPT plan), offered as engines rather than providers. */
const ENGINE_PROVIDERS = new Set(["stella", "chatgpt"]);
const ANTIGRAVITY = "antigravity";

/** Every provider this computer routes to is its own (no account decides which it may use). */
const EVERY_PROVIDER: ReadonlySet<string> = { has: () => true } as unknown as ReadonlySet<string>;

/** The model choice these preferences hold, as the account would name it. */
export const selectionOf = (preferences: LocalModelPreferencesSnapshot): CloudExecutionSelection | null =>
  cloudExecutionFromLocal(preferences, EVERY_PROVIDER);

const catalog = async (): Promise<RuntimeModelCatalogSnapshot> =>
  (await (await connectedRunner(RUNTIME_WAIT_MS)).listModels({})) as RuntimeModelCatalogSnapshot;

const runtimeService = async <T>(method: string, ...args: unknown[]): Promise<T> =>
  (await (await connectedRunner(RUNTIME_WAIT_MS)).callRuntime(method, ...args)) as T;

const antigravityStatus = () => runtimeService<AntigravityStatus | null>("antigravityStatus").catch(() => null);

type ClaudeAccounts = { configForTurn(options: { cached?: boolean }): Promise<{ signedIn?: boolean } & ClaudeLoginPlan> };

const claudeCodeLogin = async () => {
  const accounts = mainContext()?.services.claudeLocalAccounts as ClaudeAccounts | undefined;
  return (await accounts?.configForTurn({ cached: true }).catch(() => null)) ?? null;
};

const claudeCodeSignedIn = async (): Promise<boolean> => (await claudeCodeLogin())?.signedIn === true;

/** What this computer can run now: its engine sign-ins, and its providers that have models in its catalog. */
export const localModelOffer = async (root: string): Promise<LocalModelOffer> => {
  const [claudeCode, snapshot, antigravity] = await Promise.all([claudeCodeSignedIn(), catalog().catch(() => null), antigravityStatus()]);
  const withModels = new Set(expandRuntimeModelCatalogModels(snapshot).map((model) => model.provider));
  const methods = new Map<string, "api_key" | "oauth">();
  for (const managed of snapshot?.runtimeManagedProviders ?? []) if (managed.credentialless || managed.authManaged) methods.set(managed.id, "oauth");
  for (const { provider } of listLocalLlmOAuthCredentials(root)) methods.set(provider, "oauth");
  for (const { provider } of listLocalLlmCredentials(root)) methods.set(provider, "api_key");
  const providers = [...methods]
    .filter(([id]) => !ENGINE_PROVIDERS.has(id) && withModels.has(id))
    .map(([id, method]) => {
      const key = method === "api_key" ? getLocalLlmCredential(root, id)?.trim() : undefined;
      return key && key.length >= 8 ? { id, method, last4: key.slice(-4) } : { id, method };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  if (antigravity?.signedIn) providers.push({ id: ANTIGRAVITY, method: "oauth" });
  return { claudeCode, chatGpt: hasUsableChatGptProfile(root), providers };
};

const chatGptModels = async (root: string): Promise<EngineModel[]> => {
  const token = hasUsableChatGptProfile(root) ? await getChatGptAccessToken(root).catch(() => null) : null;
  if (token) return await listChatGptModels(token);
  return await runtimeService<EngineModel[]>("listChatGptCatalogModels");
};

const claudeCodeModels = async (root: string): Promise<EngineModel[]> => {
  const apiKey = getLocalLlmCredential(root, "anthropic");
  const [listed, login] = await Promise.all([
    runtimeService<{ models: Array<{ id: string; displayName: string; description?: string }> }>("listClaudeCodeModels", apiKey ? { apiKey } : {}),
    claudeCodeLogin(),
  ]);
  // Fable is left out where this computer's Claude login would pay for it in usage credits.
  return claudeModelsOffered(listed.models, claudeFableUsesCredits(login)).map((model) => ({ id: model.id, name: model.displayName, ...(model.description ? { description: model.description } : {}) }));
};

const providerModels = async (provider: string): Promise<ProviderModel[]> => {
  if (provider === ANTIGRAVITY) {
    const status = await antigravityStatus();
    return antigravityModelOptions(status?.models).map((model) => ({ id: model.id, name: model.name, reasoning: true, supportsImages: true }));
  }
  return expandRuntimeModelCatalogModels(await catalog())
    .filter((model) => model.provider === provider)
    .map((model) => ({ id: model.id, name: model.name || model.id, reasoning: model.reasoning, supportsImages: model.input.includes("image"), contextWindow: model.contextWindow }));
};

export const localEngineSource = (root: string): LocalEngineSource => ({
  setExecution(execution) {
    return selectionOf(updateLocalModelPreferences(root, (current) => localPatchForCloudExecution(current, execution)));
  },
  engineModels: (provider) => (provider === "anthropic" ? claudeCodeModels(root) : chatGptModels(root)),
  providerModels,
});

/** Where this computer keeps its sign-ins to providers and ChatGPT, beside its preferences. */
const SIGN_IN_FILES = new Set(["llm_credentials.json", "llm_oauth_credentials.json", "chatgpt_profiles.json"]);

/**
 * Calls `changed` with this computer's preferences now and whenever they change, and `signedIn`
 * whenever its provider or ChatGPT sign-ins change.
 */
export const watchLocalPreferences = (root: string, changed: (preferences: LocalModelPreferencesSnapshot) => void, signedIn: () => void = () => {}): void => {
  const report = () => {
    try {
      changed(getLocalModelPreferences(root));
    } catch (error) {
      console.error("[local-owner] couldn't read this computer's preferences:", error);
    }
  };
  report();
  try {
    watch(root, { persistent: false }, (_event, name) => {
      if (name === PREFERENCES_FILE) report();
      else if (name && SIGN_IN_FILES.has(name)) signedIn();
    });
  } catch (error) {
    console.error("[local-owner] couldn't watch this computer's preferences:", error);
  }
};
