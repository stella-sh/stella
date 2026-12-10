import { useCallback, useEffect, useMemo, useState } from "react";
import { expandRuntimeModelCatalogModels } from "@stella/contracts/model-catalog";
import { LOCAL_MODEL_PROVIDER_ID } from "@stella/contracts/local-model";
import type { ComposerNotice } from "@/features/chat/composer-notice-store";
import { useConnectPlan, type ConnectPlanOptionId } from "@/features/chat/connect-plan/use-connect-plan";
import { routeAssistantToModel } from "@/features/chat/connect-plan/route-assistant";
import { cancelHeldSend } from "@/features/chat/held-send";
import { useClaudeLocalAccounts } from "@/features/claude/use-claude-local-accounts";
import { useChatGptProfiles } from "@/features/chatgpt/use-chatgpt-profiles";
import { useLlmCredentials } from "@/global/settings/hooks/use-llm-credentials";
import { LLM_PROVIDERS, llmProviderPlaceholder } from "@/global/settings/lib/llm-providers";
import { API_KEY_PROVIDERS, DEFAULT_MODEL_BY_PROVIDER } from "@/global/settings/lib/provider-default-models";
import { isWebsiteHost } from "@/platform/capabilities";
import { openExternalUrl } from "@/platform/desktop/open-external";

const K = "chat.ownAi";

/** OpenRouter's free models: Muse Ember 1.1 answers with tools, about 50 requests a day on a free key. */
export const OPENROUTER_FREE_MODEL = "openrouter/meta/muse-ember-1.1:free";
/** Gemini 4 Hydrogen is on the Gemini API's free tier (rate-limited; Google may use what's sent to improve its products). */
export const GOOGLE_FREE_MODEL = "google/gemini-4-hydrogen";

const KEY_LINKS: Partial<Record<string, string>> = {
  openrouter: "https://openrouter.ai/keys",
  google: "https://aistudio.google.com/apikey",
  anthropic: "https://console.anthropic.com/settings/keys",
  openai: "https://platform.openai.com/api-keys",
  xai: "https://console.x.ai",
};

const OLLAMA_URL = "https://ollama.com/download";

type KeyLane = "openrouter-free" | "google-free" | "any";

type DetectedLane = {
  id: "claude" | "chatgpt" | "gemini" | "local";
  label: string;
  detail: string | null;
  brand: "anthropic" | "openai" | "antigravity" | "local";
  use: () => void;
};

type LocalModel = { ref: string; name: string };

const providerLabel = (provider: string): string =>
  LLM_PROVIDERS.find((entry) => entry.key === provider)?.label ?? provider;

const desktopDownloadUrl = () =>
  new URL("/download", (import.meta.env.VITE_STELLA_WEB_URL as string | undefined)?.trim() || "https://stella.sh").toString();

const findLocalModels = async (): Promise<LocalModel[]> => {
  const list = window.desktop?.system?.listLlmModels;
  if (!list) return [];
  try {
    const snapshot = await list({ discoverLocalModels: true });
    return expandRuntimeModelCatalogModels(snapshot)
      .filter((model) => model.provider === LOCAL_MODEL_PROVIDER_ID)
      .map((model) => ({ ref: `${LOCAL_MODEL_PROVIDER_ID}/${model.id}`, name: model.name || model.id }));
  } catch {
    return [];
  }
};

export function useConnectAi({ notice, onDismiss }: { notice: ComposerNotice; onDismiss: () => void }) {
  const plan = useConnectPlan({ notice, onDismiss });
  const { t } = plan;
  const web = isWebsiteHost();
  const claudeLocal = useClaudeLocalAccounts();
  const chatgpt = useChatGptProfiles();
  const credentials = useLlmCredentials();
  const [localModels, setLocalModels] = useState<LocalModel[] | null>(null);
  const [localHint, setLocalHint] = useState(false);
  const [keyLane, setKeyLane] = useState<KeyLane | null>(null);
  const [keyProvider, setKeyProvider] = useState<string>(API_KEY_PROVIDERS[0]);
  const [keyDraft, setKeyDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);

  useEffect(() => {
    if (web) return;
    let live = true;
    void findLocalModels().then((models) => {
      if (live) setLocalModels(models);
    });
    return () => {
      live = false;
    };
  }, [web]);

  const applyModel = useCallback(
    async (model: string, label: string): Promise<boolean> => {
      if (!(await routeAssistantToModel(model))) return false;
      plan.connectedWith(label);
      return true;
    },
    [plan],
  );

  const claudeHere = !web && claudeLocal.loaded && claudeLocal.cliInstalled && claudeLocal.signedIn;
  const chatgptHere = !web && chatgpt.available && chatgpt.usable;
  const geminiHere = !web && plan.antigravity.status?.signedIn === true;
  const firstLocal = localModels?.[0] ?? null;

  const claudeEmail = claudeLocal.loaded
    ? (claudeLocal as { configs?: Array<{ loggedIn?: boolean; email?: string }> }).configs?.find((config) => config.loggedIn)?.email ?? null
    : null;

  const detected = useMemo<DetectedLane[]>(() => {
    const lanes: DetectedLane[] = [];
    if (claudeHere) lanes.push({ id: "claude", label: t(`${K}.here.claude`), detail: claudeEmail, brand: "anthropic", use: () => plan.run("claude") });
    if (chatgptHere) lanes.push({ id: "chatgpt", label: t(`${K}.here.chatgpt`), detail: null, brand: "openai", use: () => plan.run("chatgpt") });
    if (geminiHere) lanes.push({ id: "gemini", label: t(`${K}.here.gemini`), detail: null, brand: "antigravity", use: () => plan.run("gemini") });
    if (firstLocal) {
      lanes.push({
        id: "local",
        label: t(`${K}.here.local`),
        detail: firstLocal.name,
        brand: "local",
        use: () => void applyModel(firstLocal.ref, firstLocal.name),
      });
    }
    return lanes;
  }, [chatgptHere, claudeEmail, claudeHere, firstLocal, geminiHere, plan, t, applyModel]);

  const detectedIds = new Set(detected.map((lane) => lane.id));
  const planOptions = plan.options.filter((option) => !detectedIds.has(option.id));

  const openKey = useCallback((lane: KeyLane) => {
    setKeyError(null);
    setKeyLane((current) => (current === lane ? null : lane));
    if (lane === "openrouter-free") setKeyProvider("openrouter");
    else if (lane === "google-free") setKeyProvider("google");
  }, []);

  const saveKey = useCallback(async () => {
    const plaintext = keyDraft.trim();
    if (!plaintext || saving || !keyLane) return;
    setSaving(true);
    setKeyError(null);
    try {
      const label = providerLabel(keyProvider);
      await credentials.saveApiKey(keyProvider, label, plaintext);
      const model =
        keyLane === "openrouter-free"
          ? OPENROUTER_FREE_MODEL
          : keyLane === "google-free"
            ? GOOGLE_FREE_MODEL
            : DEFAULT_MODEL_BY_PROVIDER[keyProvider];
      if (!model || !(await applyModel(model, label))) {
        setKeyError(t("chat.connectPlan.failed"));
        return;
      }
      setKeyDraft("");
      setKeyLane(null);
    } catch (caught) {
      console.warn("[connect-ai] Saving the API key failed", caught);
      setKeyError(caught instanceof Error && caught.message ? caught.message : t("chat.connectPlan.failed"));
    } finally {
      setSaving(false);
    }
  }, [credentials, keyDraft, keyLane, keyProvider, saving, t, applyModel]);

  const tryLocal = useCallback(async () => {
    const models = await findLocalModels();
    setLocalModels(models);
    const found = models[0];
    if (found) {
      await applyModel(found.ref, found.name);
      return;
    }
    setLocalHint(true);
  }, [applyModel]);

  const close = useCallback(() => {
    cancelHeldSend();
    plan.close();
  }, [plan]);

  const runPlan = useCallback((id: ConnectPlanOptionId) => plan.run(id), [plan]);

  return {
    t,
    plan,
    web,
    detected,
    planOptions,
    runPlan,
    geminiFree: !web && plan.antigravity.available
      ? {
          busy: plan.options.find((option) => option.id === "gemini")?.pending ?? false,
          downloads: plan.antigravity.status?.installed === false,
          start: () => plan.run("gemini"),
        }
      : null,
    openKey,
    keyLane,
    keyForm: {
      provider: keyProvider,
      setProvider: setKeyProvider,
      providers: API_KEY_PROVIDERS.map((provider) => ({ value: provider, label: providerLabel(provider) })),
      draft: keyDraft,
      setDraft: setKeyDraft,
      placeholder: llmProviderPlaceholder(LLM_PROVIDERS.find((entry) => entry.key === keyProvider)),
      saving,
      error: keyError,
      save: () => void saveKey(),
      getKey: KEY_LINKS[keyProvider] ? () => openExternalUrl(KEY_LINKS[keyProvider]!) : null,
    },
    local: web
      ? null
      : {
          hint: localHint,
          tryAgain: () => void tryLocal(),
          getOllama: () => openExternalUrl(OLLAMA_URL),
        },
    onComputer: web ? () => openExternalUrl(desktopDownloadUrl()) : null,
    close,
  };
}

export type ConnectAiController = ReturnType<typeof useConnectAi>;