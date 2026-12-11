import { useCallback, useEffect, useMemo, useState } from "react";
import { isEngineConnectionUsable } from "@stella/contracts/backend/engines";
import { LLM_PROVIDERS } from "@/global/settings/lib/llm-providers";
import {
  API_KEY_PROVIDERS,
  DEFAULT_MODEL_BY_PROVIDER,
} from "@/global/settings/lib/provider-default-models";
import { useT } from "@/shared/i18n";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { useClaudeLocalAccounts } from "@/features/claude/use-claude-local-accounts";
import { useClaudeLogin } from "@/features/claude/use-claude-login";
import { useClaudeInstallThenSignIn } from "@/features/claude/use-claude-cli-install";
import { useEngineConnect } from "@/features/cloud/use-engine-connect";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import { announceChatGptPlanUse, announceChatGptPlanUseOff } from "@/global/chatgpt/ChatGptBrand";
import { useChatGptProfiles } from "@/features/chatgpt/use-chatgpt-profiles";
import {
  geminiAssistantModel,
  routeAssistantToModel,
} from "@/features/chat/connect-plan/route-assistant";
import {
  fetchLocalModelPreferences,
  useLocalModelPreferences,
  type LocalModelPreferencesValue,
} from "@/features/chat/connect-plan/use-connect-plan-pill";
import type { ModelPickerEngine } from "@/global/settings/lib/engine-model-routing";
import { useDesktopServerState } from "@/global/self-host/self-host-store";
import {
  useSelfHostedServer,
  useServerDiscovery,
  useServerFeature,
} from "@/platform/backend/server-discovery";
import { switchEngine } from "@/global/settings/lib/switch-engine";
import { uiState } from "@/platform/ui-state";
import type { OnboardingChatAnswer } from "../onboarding-chat-flow";
import { noteSignInFrom } from "@/global/auth/sign-in-from";

export type SignInOptionId = "stella" | "claude" | "chatgpt" | "gemini" | "apikey";

export type SignInOption = {
  id: Exclude<SignInOptionId, "apikey">;
  brand: string;
};

type ApiKeyProvider = (typeof API_KEY_PROVIDERS)[number];

const STELLA_OPTION: SignInOption = { id: "stella", brand: "stella" };

const PLAN_OPTIONS: readonly SignInOption[] = [
  { id: "claude", brand: "anthropic" },
  { id: "chatgpt", brand: "openai" },
  { id: "gemini", brand: "antigravity" },
];

const ENGINE_DEFAULT_DECIDED_KEY = "stella-onboarding-engine-default-decided";

const K = "onboarding.chat.signin";

const hostOf = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

const apiKeyProviderOf = (model: string | undefined): string | null => {
  const provider = model?.split("/")[0];
  return provider && DEFAULT_MODEL_BY_PROVIDER[provider] ? provider : null;
};

const isApiKeyModel = (model: string | undefined): boolean =>
  apiKeyProviderOf(model) !== null;

const isGeminiModel = (model: string | undefined): boolean =>
  Boolean(model?.startsWith("antigravity/"));

type Selection = { engine: ModelPickerEngine; model: string | undefined };

const toSelection = (preferences: LocalModelPreferencesValue | null): Selection | null => {
  if (!preferences) return null;
  return {
    engine: (preferences.agentRuntimeEngine as ModelPickerEngine | undefined) ?? "default",
    model: preferences.modelOverrides?.orchestrator,
  };
};

const KEY_FORM_PROVIDERS = API_KEY_PROVIDERS.map((provider) => ({
  value: provider,
  label: LLM_PROVIDERS.find((entry) => entry.key === provider)?.label ?? provider,
}));

type ApiKeyCheckState = "idle" | "loading" | "loaded" | "error";

const optionInUse = (selection: Selection | null): SignInOptionId | null => {
  if (!selection) return null;
  if (selection.engine === "claude_code_local") return "claude";
  if (selection.engine === "codex_cli") return "chatgpt";
  if (isGeminiModel(selection.model)) return "gemini";
  if (isApiKeyModel(selection.model)) return "apikey";
  return "stella";
};

/**
 * First-run AI card: Stella's own model is in use from the start (signed out
 * it runs on the device trial), so Continue, Skip and closing setup all leave
 * a working AI. Claude, ChatGPT and Gemini plans are optional one-click rows;
 * an API key sits behind a quiet link.
 */
export function useSignInCard({
  active,
  answered,
  onAnswer,
}: {
  active: boolean;
  answered: OnboardingChatAnswer | undefined;
  onAnswer: (answer: OnboardingChatAnswer) => void;
}) {
  const t = useT();
  const session = useAuthSessionState();
  const { isAuthenticated } = useAuthState();
  const engines = useCloudEngines(isAuthenticated);
  const connect = useEngineConnect();
  const chatgpt = useChatGptProfiles();
  const claudeLocal = useClaudeLocalAccounts();
  const antigravity = useAntigravity();
  const apiKeysAvailable = Boolean(window.desktop?.system?.saveLlmCredential);
  const managedModels = useServerFeature("managedModels");
  const selfHosted = useSelfHostedServer();
  const discovery = useServerDiscovery();
  const serverState = useDesktopServerState();
  const serverName =
    discovery?.name || serverState?.name || (serverState?.backendUrl ? hostOf(serverState.backendUrl) : "");
  const stellaAvailable = managedModels && !selfHosted;
  const serverModels = selfHosted && managedModels;

  const localPrefs = useLocalModelPreferences(true);
  const selection = useMemo(() => toSelection(localPrefs.value), [localPrefs.value]);
  const selectionLoaded = localPrefs.loaded;

  const [authOpen, setAuthOpen] = useState(false);
  const [pending, setPending] = useState<SignInOptionId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [geminiStarted, setGeminiStarted] = useState(false);
  const [keyFormOpen, setKeyFormOpen] = useState(false);
  const [keyProvider, setKeyProvider] = useState<ApiKeyProvider>(API_KEY_PROVIDERS[0]);
  const [keyDraft, setKeyDraft] = useState("");
  const [savedApiKeyProviders, setSavedApiKeyProviders] = useState<string[]>([]);
  const [apiKeyCheckState, setApiKeyCheckState] = useState<ApiKeyCheckState>("idle");

  const reloadSelection = useCallback(async () => {
    await fetchLocalModelPreferences(true);
  }, []);

  const options = useMemo<SignInOption[]>(
    () =>
      PLAN_OPTIONS.filter((option) => option.id !== "gemini" || antigravity.available),
    [antigravity.available],
  );

  const inUse = optionInUse(selection);
  const selectedApiKeyProvider = apiKeyProviderOf(selection?.model);
  // Only query protected vault API keys when the user opens the API key form,
  // already selected an API-key model, or Stella's managed Starter AI isn't available.
  const shouldInspectApiKeys =
    apiKeysAvailable && (keyFormOpen || inUse === "apikey" || !stellaAvailable);

  useEffect(() => {
    if (!shouldInspectApiKeys) return;
    const list = window.desktop?.system?.listLlmCredentials;
    if (!list) {
      setApiKeyCheckState("loaded");
      return;
    }
    let cancelled = false;
    setApiKeyCheckState((current) => (current === "loaded" ? current : "loading"));
    void list()
      .then((apiKeys) => {
        if (cancelled) return;
        const activeProviders = apiKeys
          .filter((key) => key.status === "active" && Boolean(DEFAULT_MODEL_BY_PROVIDER[key.provider]))
          .map((key) => key.provider);
        setSavedApiKeyProviders(activeProviders);
        setApiKeyCheckState("loaded");
      })
      .catch(() => {
        if (cancelled) return;
        // Preserve selected API-key route when vault check fails rather than overwriting it.
        setApiKeyCheckState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [shouldInspectApiKeys]);

  const firstSavedApiKeyProvider = savedApiKeyProviders[0] ?? null;
  const apiKeyProviderVerified =
    selectedApiKeyProvider !== null
      ? savedApiKeyProviders.includes(selectedApiKeyProvider)
      : firstSavedApiKeyProvider !== null;
  const apiKeyRouteUnknown = inUse === "apikey" && apiKeyCheckState !== "loaded";

  const connected = useMemo<Record<SignInOptionId, boolean>>(() => {
    const connections = engines?.connections ?? [];
    return {
      stella: stellaAvailable,
      claude: claudeLocal.available
        ? claudeLocal.signedIn
        : connections.some((row) => row.provider === "anthropic" && isEngineConnectionUsable(row)),
      chatgpt: chatgpt.available
        ? chatgpt.usable
        : connections.some((row) => row.provider === "chatgpt" && isEngineConnectionUsable(row)),
      gemini: Boolean(antigravity.status?.signedIn),
      apikey: apiKeysAvailable && (apiKeyRouteUnknown || (apiKeyCheckState === "loaded" && apiKeyProviderVerified)),
    };
  }, [
    antigravity.status?.signedIn,
    apiKeyCheckState,
    apiKeyProviderVerified,
    apiKeyRouteUnknown,
    apiKeysAvailable,
    chatgpt.available,
    chatgpt.usable,
    claudeLocal.available,
    claudeLocal.signedIn,
    engines?.connections,
    stellaAvailable,
  ]);

  const accountHasPick: boolean | null = !isAuthenticated
    ? false
    : engines === undefined
      ? null
      : typeof engines.selectedAt === "number";
  const lensOn: SignInOptionId | null = inUse && connected[inUse] ? inUse : null;

  const applyOption = useCallback(
    async (id: SignInOptionId): Promise<boolean> => {
      let applied = false;
      if (id === "apikey") {
        const provider =
          (selectedApiKeyProvider && savedApiKeyProviders.includes(selectedApiKeyProvider)
            ? selectedApiKeyProvider
            : null) ?? firstSavedApiKeyProvider;
        applied = Boolean(
          provider &&
            (await routeAssistantToModel(DEFAULT_MODEL_BY_PROVIDER[provider]!)),
        );
      } else if (id === "gemini") {
        applied = await routeAssistantToModel(geminiAssistantModel(antigravity.status));
      } else if (id === "stella") {
        applied = await routeAssistantToModel(null);
      } else {
        applied = await switchEngine(id === "claude" ? "claude_code_local" : "codex_cli");
      }
      if (applied) await reloadSelection();
      return applied;
    },
    [
      antigravity.status,
      firstSavedApiKeyProvider,
      reloadSelection,
      savedApiKeyProviders,
      selectedApiKeyProvider,
    ],
  );

  const saveApiKeyWith = useCallback(
    async (saveToSharedStore: (provider: string, label: string, plaintext: string) => Promise<void>) => {
      const trimmed = keyDraft.trim();
      if (!trimmed) return;
      setPending("apikey");
      setError(null);
      try {
        const label =
          LLM_PROVIDERS.find((provider) => provider.key === keyProvider)?.label ?? keyProvider;
        await saveToSharedStore(keyProvider, label, trimmed);
        setSavedApiKeyProviders((prev) => (prev.includes(keyProvider) ? prev : [...prev, keyProvider]));
        setApiKeyCheckState("loaded");
        if (await routeAssistantToModel(DEFAULT_MODEL_BY_PROVIDER[keyProvider]!)) {
          await reloadSelection();
        }
        setKeyDraft("");
        setKeyFormOpen(false);
      } catch (caught) {
        console.warn("[onboarding-chat] API key save failed", caught);
        setError(t(`${K}.error`));
      } finally {
        setPending(null);
      }
    },
    [keyDraft, keyProvider, reloadSelection, t],
  );

  const ensureSelection = useCallback(async () => {
    if (!selectionLoaded || apiKeyRouteUnknown) return;
    if (!lensOn && accountHasPick === false) {
      const fallback = (["stella", ...options.map((option) => option.id), "apikey"] as const).find(
        (id) => connected[id],
      );
      if (fallback) await applyOption(fallback);
    }
  }, [accountHasPick, apiKeyRouteUnknown, applyOption, connected, lensOn, options, selectionLoaded]);

  const continueWithSelection = useCallback(async (next: () => void) => {
    await ensureSelection();
    next();
  }, [ensureSelection]);

  const claudeReady = claudeLocal.loaded && claudeLocal.cliInstalled && claudeLocal.signedIn;
  useEffect(() => {
    if (!active || answered !== undefined || !selectionLoaded || !claudeLocal.loaded || accountHasPick === null) return;
    if (uiState.getItem(ENGINE_DEFAULT_DECIDED_KEY)) return;
    uiState.setItem(ENGINE_DEFAULT_DECIDED_KEY, "1");
    if (!accountHasPick && inUse === "stella" && claudeReady) void applyOption("claude");
  }, [accountHasPick, active, answered, applyOption, claudeLocal.loaded, claudeReady, inUse, selectionLoaded]);

  const { reload: reloadClaudeLocal } = claudeLocal;
  const claudeLogin = useClaudeLogin({
    onSignedIn: () => {
      void reloadClaudeLocal();
      void applyOption("claude");
    },
  });
  const { start: startClaudeLogin } = claudeLogin;
  const cliInstall = useClaudeInstallThenSignIn({
    reload: reloadClaudeLocal,
    signIn: () => void startClaudeLogin({ place: "local", configId: "default" }),
  });
  const { run: installClaudeThenSignIn, reset: resetClaudeInstall } = cliInstall;
  const geminiRunning = geminiStarted && antigravity.signIn.state === "running";
  const busyOption: SignInOptionId | null =
    pending ??
    (claudeLogin.open || cliInstall.installing ? "claude" : geminiRunning ? "gemini" : null);

  const startGemini = useCallback(async () => {
    setGeminiStarted(true);
    if (await antigravity.start()) {
      if (!(await applyOption("gemini"))) setError(t(`${K}.error`));
    }
  }, [antigravity, applyOption, t]);

  const { start: startConnect, cancel: cancelConnect } = connect;
  const { signIn: signInChatGpt, cancelSignIn: cancelChatGptSignIn } = chatgpt;

  const handleRow = useCallback(
    async (id: SignInOptionId) => {
      if (busyOption) return;
      setError(null);
      resetClaudeInstall();
      if (connected[id]) {
        await applyOption(id);
        return;
      }
      if (id === "stella") {
        noteSignInFrom("onboarding");
        setAuthOpen(true);
        return;
      }
      if (id === "apikey") {
        setKeyFormOpen((open) => !open);
        return;
      }
      if (id === "gemini") {
        await startGemini();
        return;
      }
      if (id === "claude") {
        if (claudeLocal.available && !claudeLocal.cliInstalled) {
          if (cliInstall.available) void installClaudeThenSignIn();
          else setError(t(`${K}.claudeCliMissing`));
          return;
        }
        void startClaudeLogin(
          claudeLocal.available
            ? { place: "local", ...(claudeLocal.defaultSignedOut ? { configId: "default" } : {}) }
            : { place: "cloud" },
        );
        return;
      }
      setPending(id);
      try {
        if (chatgpt.available) {
          const profile = await signInChatGpt();
          if (profile?.planUsage) {
            announceChatGptPlanUse();
            await applyOption(id);
          } else if (profile) {
            announceChatGptPlanUseOff();
          }
        } else if (await startConnect()) {
          announceChatGptPlanUse();
          await applyOption(id);
        }
      } catch (caught) {
        console.warn("[onboarding-chat] Subscription sign-in failed", caught);
        setError(t(`${K}.error`));
      } finally {
        setPending(null);
      }
    },
    [
      applyOption,
      busyOption,
      chatgpt.available,
      claudeLocal.available,
      claudeLocal.cliInstalled,
      claudeLocal.defaultSignedOut,
      cliInstall.available,
      connected,
      installClaudeThenSignIn,
      resetClaudeInstall,
      signInChatGpt,
      startClaudeLogin,
      startConnect,
      startGemini,
      t,
    ],
  );

  const handleCancel = useCallback(() => {
    if (pending === "chatgpt" && chatgpt.available) cancelChatGptSignIn();
    else if (pending === "chatgpt") cancelConnect();
  }, [cancelChatGptSignIn, cancelConnect, chatgpt.available, pending]);

  const optionTitle = (id: SignInOptionId): string => t(`${K}.options.${id}.title`);
  const optionDetail = (id: SignInOptionId): string =>
    id === "stella" && session.hasConnectedAccount && session.user?.email
      ? session.user.email
      : t(`${K}.options.${id}.body`);
  const rowAction = (id: SignInOptionId): string =>
    connected[id]
      ? t(lensOn === id ? `${K}.inUse` : `${K}.use`)
      : t(id === "stella" ? `${K}.signIn` : `${K}.connect`);

  const signedIn = session.hasConnectedAccount;
  const settled = {
    title:
      lensOn && lensOn !== "stella"
        ? t(`${K}.settledEngine`, { name: optionTitle(lensOn) })
        : selfHosted
          ? t("selfHost.onboarding.settled", { name: serverName })
          : t(`${K}.settledTrial`),
    description:
      selfHosted || signedIn || (lensOn && lensOn !== "stella")
        ? t(`${K}.settledDesc`)
        : t(`${K}.settledTrialDesc`),
  };

  return {
    t,
    authOpen,
    setAuthOpen,
    selfHosted,
    serverModels,
    serverName,
    serverState,
    stellaOption: stellaAvailable ? STELLA_OPTION : null,
    options,
    connected,
    lensOn,
    busyOption,
    pending,
    error,
    optionTitle,
    optionDetail,
    rowAction,
    handleRow: (id: SignInOptionId) => void handleRow(id),
    startChatting: (start: () => void) => void continueWithSelection(start),
    openExtras: () => void continueWithSelection(() => onAnswer("done")),
    handleCancel,
    signIn: !selfHosted && stellaAvailable && !signedIn
      ? () => {
          noteSignInFrom("onboarding");
          setAuthOpen(true);
        }
      : null,
    apiKeysAvailable,
    keyForm: {
      open: keyFormOpen,
      toggle: () => void handleRow("apikey"),
      provider: keyProvider,
      setProvider: setKeyProvider,
      draft: keyDraft,
      setDraft: setKeyDraft,
      saveWith: (saveToSharedStore: (provider: string, label: string, plaintext: string) => Promise<void>) =>
        void saveApiKeyWith(saveToSharedStore),
      saving: pending === "apikey",
      providers: KEY_FORM_PROVIDERS,
      placeholder: LLM_PROVIDERS.find((entry) => entry.key === keyProvider)?.placeholder,
    },
    claudeLogin,
    cliInstall,
    installClaudeThenSignIn: () => void installClaudeThenSignIn(),
    connect,
    antigravity,
    geminiPrompt: geminiStarted && antigravity.signIn.state !== "idle",
    retryGemini: () => void startGemini(),
    settled,
  };
}

export type SignInCardController = ReturnType<typeof useSignInCard>;
