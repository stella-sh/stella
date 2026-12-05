import { Button, Icon, Icons, Notice, Segmented, Switch, showToast, withStroke } from "../kit";
import { useAgentModelPicker } from "./AgentModelPicker.styles";
import { useEnginePlace } from "../global/execution-placement/engine-place.styles";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ProviderModelPanel } from "./ProviderModelPanel";
import { EngineScopedModelList } from "./EngineScopedModelList";
import { InAgentModelPicker } from "./model-picker-scope";
import { ProviderOnlyPicker, type ProviderOption, } from "./ProviderOnlyPicker";
import { VoiceCatalogPicker } from "./VoiceCatalogPicker";
import { useRealtimeVoiceVisible, useStellaLiveVoicePlan } from "@/shared/lib/realtime-voice-visibility";
import { coerceRealtimeVoiceProvider, resolveReadAloudProvider, type ReadAloudVoiceProvider, type RealtimeVoicePreferences, type RealtimeVoiceUnderlyingProvider, } from "@stella/contracts/local-preferences";
import { useStellaModelsSignIn } from "@/global/auth/hooks/use-stella-models-sign-in";
import { saveModelSelection } from "@/global/settings/lib/save-model-selection";
import { rediscoverLocalModels, useModelCatalog } from "@/global/settings/hooks/use-model-catalog";
import { useClaudeCodeModelCatalog } from "@/global/settings/hooks/use-claude-code-model-catalog";
import { useClaudeFableUsesCredits } from "@/features/claude/use-claude-fable-credits";
import { claudeModelsOffered, isClaudeFableModel } from "@stella/contracts/claude-plan";
import { getStellaResolvedModelName } from "@/global/settings/lib/model-catalog";
import { buildModelDefaultsMap, buildResolvedModelDefaultsMap, getConfigurableAgents, getDefaultModelOptionLabel, getModelPickerDisplayLabel, getLocalModelDefaults, normalizeModelOverrides, } from "@/global/settings/lib/model-defaults";
import { listReasoningEffortOptions, reasoningLevelsForModel, type ReasoningEffortOptionId, } from "@/global/settings/lib/reasoning-effort-options";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import { normalizeReasoningEffortLevel, reasoningEffortRunsAt } from "@stella/contracts/reasoning-effort";
import { recordRecentModel } from "@/global/settings/lib/recent-models";
import { getPlanLabel, isRestrictedModelOverrideAudience, } from "@/global/billing/audience";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { isSelfHostedServer } from "@/platform/backend/server-discovery";
import { EnginePlace, enginePlaceBadge } from "../global/execution-placement/EnginePlace";
import { modelBlockedAt, planSignedInAt, useModelDestination } from "@/features/execution-placement/use-model-destination";
import { AntigravityModelSection } from "../global/antigravity/AntigravityModelSection";
import { antigravityModelInUse, antigravityModelOptions, currentModelReference } from "@stella/contracts/engine-model-catalog";
import { announceChatGptPlanUse, ChatGptPlanInUse } from "../global/chatgpt/ChatGptBrand";
import { useChatGptProfiles } from "@/features/chatgpt/use-chatgpt-profiles";
import { useT } from "@/shared/i18n";
import { buildEngineReasoningPatch, buildEngineRoutingPatch, buildEngineTransitionReasoningPatch, buildModelSelectionPatch, DEFAULT_CHATGPT_MODEL, DEFAULT_CLAUDE_CODE_MODEL, formatRecentEngineModelId, fromChatGptModelId, getActiveEngineModelId, isStellaModelId, listChatGptCatalogModels, CHATGPT_PROVIDER, resolveChatGptEngineModel, type ModelPickerEngine, } from "@/global/settings/lib/engine-model-routing";
import { isWebsiteHost } from "@/platform/capabilities";
import { WebsiteModelPicker } from "./WebsiteModelPicker";
import { settingsPlace } from "@/global/settings/settings-place";
import { steadyNow } from "@stella/contracts/server-clock";
import { readBackendAccountEpoch, subscribeBackendAccount } from "@/platform/backend/backend-client";
import {
    beginModelMutation,
    captureModelScope,
    endModelMutation,
    isModelMutationCurrent,
    isModelScopeCurrent,
    isModelTargetKeyCurrent,
    modelPreferences,
    readCachedModelPreferences,
    useModelMutationPending,
    writeCachedModelPreferences,
    type ModelScope,
} from "./model-preferences";
import type { LocalModelPreferences } from "@stella/contracts/desktop/desktop-types";
import { useChatComputerLabel, useChatComputerModels } from "@/features/execution-placement/chat-computer";

type ImageGenerationProvider = "stella" | "openai" | "openrouter" | "fal";
type ImageGenerationPreferences = {
    provider: ImageGenerationProvider;
    model?: string;
};
type ReasoningEffort = ReasoningEffortOptionId;

interface AgentModelPickerProps {
    active?: boolean;
    onSelected?: () => void;
    className?: string;
    surface?: "sidebar" | "settings";
    focusSection?: {
        section: string;
        seq: number;
    } | null;
}
const ASSISTANT_TARGET = "__assistant__";
const IMAGE_TARGET = "__image__";
const VOICE_TARGET = "__voice__";
const ENGINE_PENDING_TARGET = "__engine__";
const NATIVE_CLAUDE_CODE_RUNTIME_PENDING_TARGET = "__native_claude_code_runtime__";
const CHATGPT_SECTION_KEY = "chatgpt-engine";
const CLAUDE_CODE_SECTION_KEY = "claude-code-engine";
const ANTIGRAVITY_SECTION_KEY = "antigravity";
const antigravityRows = (models: readonly string[] | undefined) => antigravityModelOptions(models).map((model) => ({ id: model.id, label: model.name, description: model.description }));
const HIDDEN_CATALOG_PROVIDERS = ["chatgpt", ANTIGRAVITY_SECTION_KEY];
const SECTION_ORDER = [
    "stella",
    CLAUDE_CODE_SECTION_KEY,
    CHATGPT_SECTION_KEY,
    ANTIGRAVITY_SECTION_KEY,
    "xai",
    "meta",
    "openrouter",
];
function sectionOfModelValue(value: string): string {
    if (!value || value.startsWith("stella/"))
        return "stella";
    if (value.startsWith("codex-cli/") || value.startsWith("chatgpt/")) {
        return CHATGPT_SECTION_KEY;
    }
    if (value.startsWith("claude-code/"))
        return CLAUDE_CODE_SECTION_KEY;
    const slash = value.indexOf("/");
    return slash > 0 ? value.slice(0, slash) : "stella";
}
const ASSISTANT_AGENT_KEYS: readonly string[] = ["orchestrator", "general"];
const DEFAULT_IMAGE_GENERATION: ImageGenerationPreferences = {
    provider: "stella",
};
const DEFAULT_REALTIME_VOICE: RealtimeVoicePreferences = {
    provider: "stella",
};
export const IMAGE_PROVIDER_OPTIONS: readonly ProviderOption[] = [
    { key: "stella", label: "Stella" },
    { key: "openai", label: "OpenAI" },
    { key: "openrouter", label: "OpenRouter" },
    { key: "fal", label: "fal" },
];
const VOICE_PROVIDER_OPTIONS: readonly ProviderOption[] = [
    { key: "stella", label: "Stella" },
    { key: "openai", label: "OpenAI" },
    { key: "xai", label: "xAI" },
];
const CHATGPT_MODELS_FRESH_MS = 60_000;
// Account- and profile-scoped cache of ChatGPT account models with bounded revalidation.
let cachedChatGptAccountModels: {
    epoch: number;
    profileId: string | null;
    models: Array<{ id: string; name: string }>;
    fetchedAt: number;
} | null = null;
let chatGptModelsGeneration = 0;
subscribeBackendAccount(() => {
    chatGptModelsGeneration += 1;
    cachedChatGptAccountModels = null;
});

const readValidChatGptAccountModels = (profileId: string | null): {
    models: Array<{ id: string; name: string }>;
    fresh: boolean;
} | null => {
    if (!cachedChatGptAccountModels ||
        cachedChatGptAccountModels.epoch !== readBackendAccountEpoch() ||
        cachedChatGptAccountModels.profileId !== profileId) {
        return null;
    }
    return {
        models: cachedChatGptAccountModels.models,
        fresh: steadyNow() - cachedChatGptAccountModels.fetchedAt < CHATGPT_MODELS_FRESH_MS,
    };
};

export function warmAgentModelPickerCache() {
    if (readCachedModelPreferences())
        return;
    const scope = captureModelScope();
    void modelPreferences.get(scope).catch(() => undefined);
}
function useByokProviderOptions(options: readonly ProviderOption[]): ProviderOption[] {
    const t = useT();
    return useMemo(() => options.map((option) => option.key === "stella"
        ? option
        : {
            ...option,
            description: t("settings.agentModelPicker.byokDescription", {
                provider: option.label,
            }),
        }), [options, t]);
}
export function AgentModelPicker(props: AgentModelPickerProps) {
    return isWebsiteHost() ? <WebsiteModelPicker {...props} /> : <DesktopAgentModelPicker {...props} />;
}

function DesktopAgentModelPicker({ active = true, onSelected, surface = "sidebar", focusSection = null, }: AgentModelPickerProps) {
  const s = useAgentModelPicker();
  const sEnginePlace = useEnginePlace();
    const t = useT();
    const { destination, computers } = useModelDestination();
    // Fable is left out where the Claude login a pick runs on would pay for it in usage credits.
    const fableOnCredits = useClaudeFableUsesCredits(destination);
    const antigravityHere = useAntigravity().status;
    const runsElsewhere = destination.kind !== "here";
    const askToSignInForStella = useStellaModelsSignIn();
    const imageProviderOptions = useByokProviderOptions(IMAGE_PROVIDER_OPTIONS);
    const stellaLiveVoice = useStellaLiveVoicePlan();
    const voiceProviderChoices = useByokProviderOptions(VOICE_PROVIDER_OPTIONS);
    // Stella's own live voice is on paid plans only; Free can still talk on its own key.
    const voiceProviderOptions = useMemo(
        () => stellaLiveVoice ? voiceProviderChoices : voiceProviderChoices.filter((option) => option.key !== "stella"),
        [stellaLiveVoice, voiceProviderChoices],
    );
    const voiceVisible = useRealtimeVoiceVisible();
    const { allModels, defaults: stellaDefaultModels, groups, refresh, refreshing, audience, error: catalogError, } = useModelCatalog();
    useEffect(() => rediscoverLocalModels(), []);
    const [preferences, setPreferencesRaw] = useState<LocalModelPreferences | null>(() => readCachedModelPreferences());
    const pendingAgent = useModelMutationPending();
    const [error, setError] = useState<string | null>(null);
    const [claudeCodeSectionOpen, setClaudeCodeSectionOpen] = useState(false);
    const committedEngine = preferences?.agentRuntimeEngine ?? "default";
    const chatGptProfiles = useChatGptProfiles();
    const { signIn: signInChatGpt, cancelSignIn: cancelChatGptSignIn } = chatGptProfiles;
    // In another computer's chat, ChatGPT is that computer's sign-in and its models.
    const onComputer = useChatComputerLabel() !== null;
    const computerModels = useChatComputerModels();
    const chatGptConnection: "checking" | "connected" | "disconnected" = onComputer
        ? !computerModels
            ? "checking"
            : computerModels.signedIn.includes("chatgpt")
                ? "connected"
                : "disconnected"
        : !chatGptProfiles.loaded
            ? "checking"
            : chatGptProfiles.usable
                ? "connected"
                : "disconnected";
    const activeChatGptProfileId = chatGptProfiles.profiles.find((profile) => profile.active)?.id ?? null;
    const [ownChatGptAccountModels, setChatGptAccountModels] = useState<Array<{ id: string; name: string }> | null>(
        () => readValidChatGptAccountModels(activeChatGptProfileId)?.models ?? null,
    );
    const chatGptAccountModels = onComputer
        ? computerModels?.chatGpt.length ? computerModels.chatGpt : null
        : ownChatGptAccountModels;
    const mountedRef = useRef(true);
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);
    const chatGptModelsReqSeqRef = useRef(0);
    const refreshChatGptAccountModels = useCallback(async (options?: { force?: boolean; profileId?: string | null }): Promise<Array<{ id: string; name: string }> | null> => {
        const targetProfileId = options && "profileId" in options ? (options.profileId ?? null) : activeChatGptProfileId;
        const cached = options?.force ? null : readValidChatGptAccountModels(targetProfileId);
        if (cached?.fresh) {
            if (mountedRef.current)
                setChatGptAccountModels(cached.models);
            return cached.models;
        }
        if (options?.force) {
            chatGptModelsGeneration += 1;
            cachedChatGptAccountModels = null;
        }
        const epoch = readBackendAccountEpoch();
        const gen = chatGptModelsGeneration;
        const seq = ++chatGptModelsReqSeqRef.current;
        try {
            const result = await window.desktop?.system?.listChatGptModels?.();
            if (!result || epoch !== readBackendAccountEpoch() || gen !== chatGptModelsGeneration) {
                return null;
            }
            if (result.source === "account") {
                cachedChatGptAccountModels = {
                    epoch,
                    profileId: targetProfileId,
                    models: result.models,
                    fetchedAt: steadyNow(),
                };
                if (mountedRef.current && seq === chatGptModelsReqSeqRef.current) {
                    setChatGptAccountModels(result.models);
                }
                return result.models;
            }
            cachedChatGptAccountModels = null;
            if (mountedRef.current && seq === chatGptModelsReqSeqRef.current) {
                setChatGptAccountModels(null);
            }
            return null;
        }
        catch {
            return null;
        }
    }, [activeChatGptProfileId]);
    useEffect(() => {
        if (onComputer || chatGptConnection !== "connected") {
            if (chatGptConnection === "disconnected") {
                chatGptModelsGeneration += 1;
                cachedChatGptAccountModels = null;
            }
            chatGptModelsReqSeqRef.current += 1;
            setChatGptAccountModels(null);
            return;
        }
        const cached = readValidChatGptAccountModels(activeChatGptProfileId);
        if (cached) {
            setChatGptAccountModels(cached.models);
            if (cached.fresh)
                return;
        }
        else {
            setChatGptAccountModels(null);
        }
        if (!active)
            return;
        void refreshChatGptAccountModels({ profileId: activeChatGptProfileId });
    }, [active, activeChatGptProfileId, chatGptConnection, onComputer, refreshChatGptAccountModels]);
    const [chatGptRoutedNotice, setChatGptRoutedNotice] = useState<string | null>(null);
    const setPreferences = useCallback((updater: LocalModelPreferences | null | ((previous: LocalModelPreferences | null) => LocalModelPreferences | null), scope?: ModelScope) => {
        if (scope && !isModelScopeCurrent(scope))
            return;
        setPreferencesRaw((current) => {
            if (scope && !isModelScopeCurrent(scope))
                return current;
            const next = typeof updater === "function" ? updater(current) : updater;
            if (next)
                writeCachedModelPreferences(next, scope);
            return next;
        });
    }, []);
    const loadSeqRef = useRef(0);
    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            const seq = ++loadSeqRef.current;
            const scope = captureModelScope();
            try {
                const next = await modelPreferences.get(scope);
                if (cancelled || seq !== loadSeqRef.current || !isModelScopeCurrent(scope))
                    return;
                if (next || modelPreferences.remote()) {
                    setPreferences(next, scope);
                    setError(null);
                }
            }
            catch (caught) {
                if (!cancelled && seq === loadSeqRef.current && isModelScopeCurrent(scope)) {
                    setError(caught instanceof Error
                        ? caught.message
                        : t("settings.agentModelPicker.errors.loadPreferences"));
                }
            }
        };
        void load();
        const onExternalChange = () => {
            void load();
        };
        window.addEventListener("stella:local-model-preferences-changed", onExternalChange);
        return () => {
            cancelled = true;
            window.removeEventListener("stella:local-model-preferences-changed", onExternalChange);
        };
    }, [setPreferences, t]);
    const modelDefaults = useMemo(() => {
        if (!preferences)
            return undefined;
        return getLocalModelDefaults(preferences.defaultModels, stellaDefaultModels);
    }, [preferences, stellaDefaultModels]);
    const modelNamesById = useMemo(() => {
        const next = new Map<string, string>();
        for (const model of allModels) {
            const label = model.provider === "stella"
                ? getStellaResolvedModelName(model)
                : model.name;
            next.set(model.id, label);
            if (model.upstreamModel)
                next.set(model.upstreamModel, label);
        }
        return next;
    }, [allModels]);
    const chatGptCatalogModels = useMemo(() => listChatGptCatalogModels(allModels), [allModels]);
    const chatGptRegistryIds = useMemo(() => chatGptCatalogModels.map((model) => model.modelId), [chatGptCatalogModels]);
    const chatGptRegistryOptions = useMemo(() => chatGptCatalogModels.map((model) => ({
        id: model.modelId,
        label: model.name || model.modelId,
    })), [chatGptCatalogModels]);
    const chatGptModels = useMemo(() => chatGptAccountModels
        ? chatGptAccountModels.map((model) => ({
            id: model.id,
            label: model.name || model.id,
        }))
        : chatGptRegistryOptions, [chatGptAccountModels, chatGptRegistryOptions]);
    const savedChatGptOverride = preferences
        ? fromChatGptModelId(preferences.modelOverrides.orchestrator ??
            preferences.modelOverrides.general ??
            "")
        : null;
    const selectedChatGptModel = savedChatGptOverride ?? preferences?.codexModel ?? DEFAULT_CHATGPT_MODEL;
    const chatGptDisplayModels = chatGptModels.length > 0
        ? chatGptModels
        : chatGptRegistryOptions;
    const selectedClaudeCodeModel = preferences?.claudeCodeModel || DEFAULT_CLAUDE_CODE_MODEL;
    const [oauthPendingProvider, setOauthPendingProvider] = useState<string | null>(null);
    const migrationAttemptedRef = useRef<string | null>(null);
    const cancelPendingOAuth = useCallback(async () => {
        setOauthPendingProvider(null);
        cancelChatGptSignIn();
    }, [cancelChatGptSignIn]);
    useEffect(() => {
        if (!preferences ||
            onComputer ||
            pendingAgent !== null ||
            preferences.agentRuntimeEngine !== "codex_cli" ||
            chatGptConnection !== "connected" ||
            !chatGptModels.some((model) => model.id === selectedChatGptModel)) {
            return;
        }
        const route = `${CHATGPT_PROVIDER}/${selectedChatGptModel}`;
        if (preferences.modelOverrides.orchestrator === route &&
            preferences.modelOverrides.general === route) {
            return;
        }
        const migrationKey = `${selectedChatGptModel}:${preferences.modelOverrides.orchestrator ?? ""}:${preferences.modelOverrides.general ?? ""}`;
        if (migrationAttemptedRef.current === migrationKey)
            return;
        const scope = captureModelScope();
        const lock = beginModelMutation(ENGINE_PENDING_TARGET);
        if (lock === null)
            return;
        migrationAttemptedRef.current = migrationKey;
        const patch = {
            ...buildEngineRoutingPatch(preferences, "codex_cli", selectedChatGptModel),
            ...buildEngineTransitionReasoningPatch(preferences, "codex_cli"),
        };
        void (async () => {
            try {
                const saved = await modelPreferences.set(patch, scope);
                if (!isModelMutationCurrent(lock, scope))
                    return;
                if (saved)
                    setPreferences(saved, scope);
                window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
            }
            catch (caught) {
                if (isModelMutationCurrent(lock, scope)) {
                    setError(caught instanceof Error
                        ? caught.message
                        : t("settings.agentModelPicker.errors.chatGptMigration"));
                }
            }
            finally {
                endModelMutation(lock);
            }
        })();
    }, [
        chatGptConnection,
        chatGptModels,
        onComputer,
        pendingAgent,
        preferences,
        selectedChatGptModel,
        setPreferences,
        t,
    ]);
    const defaultModelMap = useMemo(() => buildModelDefaultsMap(modelDefaults), [modelDefaults]);
    const resolvedDefaultModelMap = useMemo(() => buildResolvedModelDefaultsMap(modelDefaults), [modelDefaults]);
    const overrides = useMemo(() => {
        if (!preferences)
            return {};
        return normalizeModelOverrides(preferences.modelOverrides);
    }, [preferences]);
    const configurableAgents = useMemo(() => getConfigurableAgents(modelDefaults), [modelDefaults]);
    const initialActiveAgent = surface === "settings"
        ? (configurableAgents[0]?.key ?? "orchestrator")
        : ASSISTANT_TARGET;
    const [activeAgent, setActiveAgent] = useState(initialActiveAgent);
    useEffect(() => {
        if (surface !== "settings")
            return;
        if (configurableAgents.length === 0)
            return;
        if (activeAgent === IMAGE_TARGET ||
            (activeAgent === VOICE_TARGET && voiceVisible) ||
            configurableAgents.some((entry) => entry.key === activeAgent)) {
            return;
        }
        setActiveAgent(configurableAgents[0].key);
    }, [activeAgent, configurableAgents, surface, voiceVisible]);
    const focusSeq = focusSection?.seq ?? 0;
    useEffect(() => {
        if (focusSeq && surface !== "settings")
            setActiveAgent(ASSISTANT_TARGET);
    }, [focusSeq, surface]);
    const activeAssistant = activeAgent === ASSISTANT_TARGET;
    const activeImage = activeAgent === IMAGE_TARGET;
    const activeVoice = activeAgent === VOICE_TARGET && voiceVisible;
    const activeProviderSetting = activeImage || activeVoice;
    const activeModelValue = activeAssistant
        ? (overrides.orchestrator ?? overrides.general ?? "")
        : (overrides[activeAgent] ?? "");
    const activeSectionKey = committedEngine === "codex_cli"
        ? CHATGPT_SECTION_KEY
        : committedEngine === "claude_code_local"
            ? CLAUDE_CODE_SECTION_KEY
            : sectionOfModelValue(activeModelValue);
    const claudeCodeCatalog = useClaudeCodeModelCatalog(active && (claudeCodeSectionOpen || committedEngine === "claude_code_local"));
    const claudeCodeModels = useMemo(() => claudeCodeCatalog.models
        ? claudeModelsOffered(claudeCodeCatalog.models, fableOnCredits).map((model) => ({
            id: model.id,
            label: model.displayName || model.id,
            description: model.description,
        }))
        : null, [claudeCodeCatalog.models, fableOnCredits]);
    const claudeCodeModelsLoading = claudeCodeCatalog.loading;
    const lastToastedErrorRef = useRef<string | null>(null);
    useEffect(() => {
        if (!error) {
            lastToastedErrorRef.current = null;
            return;
        }
        if (!active || lastToastedErrorRef.current === error)
            return;
        lastToastedErrorRef.current = error;
        showToast({
            title: t("settings.agentModelPicker.errors.updateTitle"),
            description: error,
            variant: "error",
        });
    }, [active, error, t]);
    const assistantWriteKeys = ASSISTANT_AGENT_KEYS;
    const canonicalAgentKey = activeAssistant
        ? ASSISTANT_AGENT_KEYS[0]
        : activeAgent;
    const handleSelect = useCallback(async (value: string) => {
        if (!preferences || pendingAgent)
            return;
        const selectionTarget = activeAssistant
            ? {
                assistant: true as const,
                configurableAgentKeys: configurableAgents.map((agent) => agent.key),
            }
            : { agentKey: activeAgent };
        const scope = captureModelScope();
        if (!modelPreferences.remote() && isStellaModelId(value) && askToSignInForStella(() => {
            if (!isModelTargetKeyCurrent(scope.targetKey))
                return;
            void saveModelSelection(value, selectionTarget);
        }))
            return;
        const lock = beginModelMutation(activeAgent);
        if (lock === null)
            return;
        if (preferences.agentRuntimeEngine !== "default")
            migrationAttemptedRef.current = null;
        const patch = buildModelSelectionPatch(preferences, value, selectionTarget);
        setPreferences({ ...preferences, ...patch }, scope);
        try {
            const saved = await modelPreferences.set(patch, scope);
            if (!isModelMutationCurrent(lock, scope))
                return;
            if (saved)
                setPreferences(saved, scope);
            window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
            if (value)
                recordRecentModel(value);
            setError(null);
            onSelected?.();
        }
        catch (caught) {
            if (isModelMutationCurrent(lock, scope)) {
                setPreferences(preferences, scope);
                setError(caught instanceof Error
                    ? caught.message
                    : t("settings.agentModelPicker.errors.updateModel"));
            }
        }
        finally {
            endModelMutation(lock);
        }
    }, [
        activeAgent,
        activeAssistant,
        askToSignInForStella,
        configurableAgents,
        onSelected,
        pendingAgent,
        preferences,
        setPreferences,
        t,
    ]);
    const commitEngineSelection = useCallback(async (engine: ModelPickerEngine, modelId?: string, options?: { explicit?: boolean }): Promise<boolean> => {
        if (!preferences || pendingAgent)
            return false;
        const scope = captureModelScope();
        const lock = beginModelMutation(ENGINE_PENDING_TARGET);
        if (lock === null)
            return false;
        migrationAttemptedRef.current = null;
        const previous = preferences;
        setError(null);
        setChatGptRoutedNotice(null);
        let effectiveModelId = modelId;
        let connectCancelled = false;
        try {
            if (engine === "codex_cli") {
                const selectedModel = modelId?.trim() || preferences.codexModel;
                let availableChatGptModelIds = chatGptModels.map((model) => model.id);
                if (chatGptConnection !== "connected" && !runsElsewhere) {
                    setOauthPendingProvider(CHATGPT_PROVIDER);
                    const profile = await signInChatGpt().finally(() => setOauthPendingProvider(null));
                    if (!isModelMutationCurrent(lock, scope))
                        return false;
                    if (!profile) {
                        connectCancelled = true;
                        throw new Error(t("settings.agentModelPicker.errors.chatGptNotConnected"));
                    }
                    if (!profile.planUsage) {
                        throw new Error(t("settings.agentModelPicker.errors.chatGptPlanUsageOff", { place: settingsPlace(t, "settings.tabs.ai") }));
                    }
                    announceChatGptPlanUse();
                    const freshAccountModels = await refreshChatGptAccountModels({ force: true, profileId: profile.id });
                    if (!isModelMutationCurrent(lock, scope))
                        return false;
                    if (freshAccountModels && freshAccountModels.length > 0) {
                        availableChatGptModelIds = freshAccountModels.map((model) => model.id);
                    }
                }
                const resolution = resolveChatGptEngineModel(selectedModel, availableChatGptModelIds, chatGptRegistryIds, DEFAULT_CHATGPT_MODEL);
                if (resolution.kind === "unavailable") {
                    throw new Error(t("settings.agentModelPicker.errors.chatGptNoModels"));
                }
                effectiveModelId = resolution.modelId;
                if (resolution.kind === "rerouted") {
                    setChatGptRoutedNotice(t("settings.agentModelPicker.chatGptRouted", {
                        model: resolution.modelId,
                    }));
                }
            }
            if (!isModelMutationCurrent(lock, scope))
                return false;
            const patch: Partial<LocalModelPreferences> = {
                ...buildEngineRoutingPatch(preferences, engine, effectiveModelId),
                ...buildEngineTransitionReasoningPatch(preferences, engine),
                ...(engine === "codex_cli" && options?.explicit
                    ? { codexModelExplicit: true }
                    : {}),
            };
            const optimistic = { ...preferences, ...patch };
            setPreferences(optimistic, scope);
            const saved = await modelPreferences.set(patch, scope);
            if (!isModelMutationCurrent(lock, scope))
                return false;
            if (saved)
                setPreferences(saved, scope);
            window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
            const committed = saved ?? optimistic;
            const recentEngineId = formatRecentEngineModelId(engine, engine === "codex_cli"
                ? effectiveModelId || committed.codexModel
                : effectiveModelId || committed.claudeCodeModel);
            if (recentEngineId)
                recordRecentModel(recentEngineId);
            return true;
        }
        catch (caught) {
            if (isModelMutationCurrent(lock, scope)) {
                setPreferences(previous, scope);
                if (!connectCancelled) {
                    setError(caught instanceof Error && caught.message.trim()
                        ? caught.message
                        : engine === "codex_cli"
                            ? t("settings.agentModelPicker.errors.connectChatGpt")
                            : t("settings.agentModelPicker.errors.updateEngine"));
                }
            }
            return false;
        }
        finally {
            endModelMutation(lock);
        }
    }, [
        chatGptConnection,
        chatGptModels,
        chatGptRegistryIds,
        signInChatGpt,
        pendingAgent,
        preferences,
        refreshChatGptAccountModels,
        runsElsewhere,
        setPreferences,
        t,
    ]);
    const handleEngineModelSelect = useCallback(async (engine: ModelPickerEngine, modelId: string) => {
        if (!preferences)
            return;
        const saved = await commitEngineSelection(engine, modelId, {
            explicit: true,
        });
        if (saved)
            onSelected?.();
    }, [commitEngineSelection, onSelected, preferences]);
    const handleImageProviderSelect = useCallback(async (providerKey: string) => {
        if (!preferences || pendingAgent)
            return;
        const previousImageGeneration = preferences.imageGeneration ?? DEFAULT_IMAGE_GENERATION;
        const nextImageGeneration: ImageGenerationPreferences = providerKey === "openai"
            ? { provider: "openai" }
            : providerKey === "openrouter"
                ? { provider: "openrouter" }
                : providerKey === "fal"
                    ? { provider: "fal" }
                    : { provider: "stella" };
        const scope = captureModelScope();
        if (nextImageGeneration.provider === "stella" &&
            askToSignInForStella(() => {
                if (!isModelTargetKeyCurrent(scope.targetKey))
                    return;
                void modelPreferences.set({ imageGeneration: nextImageGeneration });
            }))
            return;
        const lock = beginModelMutation(IMAGE_TARGET);
        if (lock === null)
            return;
        setPreferences({
            ...preferences,
            imageGeneration: nextImageGeneration,
        }, scope);
        try {
            const saved = await modelPreferences.set({
                imageGeneration: nextImageGeneration,
            }, scope);
            if (!isModelMutationCurrent(lock, scope))
                return;
            if (saved)
                setPreferences(saved, scope);
            setError(null);
            onSelected?.();
        }
        catch (caught) {
            if (isModelMutationCurrent(lock, scope)) {
                setPreferences((current) => current
                    ? { ...current, imageGeneration: previousImageGeneration }
                    : current, scope);
                setError(caught instanceof Error
                    ? caught.message
                    : t("settings.agentModelPicker.errors.updateImage"));
            }
        }
        finally {
            endModelMutation(lock);
        }
    }, [askToSignInForStella, onSelected, pendingAgent, preferences, setPreferences, t]);
    const patchRealtimeVoice = useCallback(async (next: RealtimeVoicePreferences, errorLabel: string) => {
        if (!preferences)
            return;
        const scope = captureModelScope();
        const previous = preferences.realtimeVoice ?? DEFAULT_REALTIME_VOICE;
        setPreferences({ ...preferences, realtimeVoice: next }, scope);
        try {
            await modelPreferences.set({
                realtimeVoice: next,
            }, scope);
            if (isModelScopeCurrent(scope))
                setError(null);
        }
        catch (caught) {
            if (isModelScopeCurrent(scope)) {
                setPreferences((current) => current ? { ...current, realtimeVoice: previous } : current, scope);
                setError(caught instanceof Error ? caught.message : errorLabel);
            }
        }
    }, [preferences, setPreferences]);
    const handleVoiceSelect = useCallback((underlyingProvider: RealtimeVoiceUnderlyingProvider, voiceId: string) => {
        const previous = preferences?.realtimeVoice ?? DEFAULT_REALTIME_VOICE;
        void patchRealtimeVoice({
            ...previous,
            voices: { ...(previous.voices ?? {}), [underlyingProvider]: voiceId },
        }, t("settings.agentModelPicker.errors.updateVoice"));
    }, [patchRealtimeVoice, preferences, t]);
    const handleReadAloudProviderSelect = useCallback((provider: ReadAloudVoiceProvider) => {
        const previous = preferences?.realtimeVoice ?? DEFAULT_REALTIME_VOICE;
        if (resolveReadAloudProvider(previous) === provider)
            return;
        void patchRealtimeVoice({ ...previous, readAloudProvider: provider }, t("settings.agentModelPicker.errors.updateReadAloud"));
    }, [patchRealtimeVoice, preferences, t]);
    const handleReadAloudVoiceSelect = useCallback((voiceId: string) => {
        const previous = preferences?.realtimeVoice ?? DEFAULT_REALTIME_VOICE;
        if (previous.voices?.stella === voiceId)
            return;
        void patchRealtimeVoice({
            ...previous,
            voices: { ...(previous.voices ?? {}), stella: voiceId },
        }, t("settings.agentModelPicker.errors.updateVoice"));
    }, [patchRealtimeVoice, preferences, t]);
    const handleVoiceProviderSelect = useCallback(async (providerKey: string) => {
        if (!preferences || pendingAgent)
            return;
        const previous = preferences.realtimeVoice ?? DEFAULT_REALTIME_VOICE;
        const next = {
            provider: coerceRealtimeVoiceProvider(providerKey),
            ...(previous.voices ? { voices: previous.voices } : {}),
            ...(previous.enabled !== undefined
                ? { enabled: previous.enabled }
                : {}),
            ...(previous.readAloudProvider
                ? { readAloudProvider: previous.readAloudProvider }
                : {}),
        };
        const scope = captureModelScope();
        if (next.provider === "stella" &&
            askToSignInForStella(() => {
                if (!isModelTargetKeyCurrent(scope.targetKey))
                    return;
                void modelPreferences.set({ realtimeVoice: next });
            }))
            return;
        const lock = beginModelMutation(VOICE_TARGET);
        if (lock === null)
            return;
        setPreferences({ ...preferences, realtimeVoice: next }, scope);
        try {
            const saved = await modelPreferences.set({
                realtimeVoice: next,
            }, scope);
            if (!isModelMutationCurrent(lock, scope))
                return;
            if (saved)
                setPreferences(saved, scope);
            setError(null);
            onSelected?.();
        }
        catch (caught) {
            if (isModelMutationCurrent(lock, scope)) {
                setPreferences((current) => current ? { ...current, realtimeVoice: previous } : current, scope);
                setError(caught instanceof Error
                    ? caught.message
                    : t("settings.agentModelPicker.errors.updateVoice"));
            }
        }
        finally {
            endModelMutation(lock);
        }
    }, [askToSignInForStella, onSelected, pendingAgent, preferences, setPreferences, t]);
    const handleReasoningEffortSelect = useCallback(async (effort: ReasoningEffort) => {
        if (!preferences || pendingAgent)
            return;
        const scope = captureModelScope();
        const lock = beginModelMutation(activeAgent);
        if (lock === null)
            return;
        migrationAttemptedRef.current = null;
        const selectedEngine = preferences.agentRuntimeEngine;
        const writeKeys = activeAssistant ? assistantWriteKeys : [activeAgent];
        const previousReasoningEfforts = {
            ...(preferences.reasoningEfforts ?? {}),
        };
        const patch = buildEngineReasoningPatch(preferences, selectedEngine, effort, writeKeys);
        setPreferences({
            ...preferences,
            ...patch,
        }, scope);
        try {
            const saved = await modelPreferences.set(patch, scope);
            if (!isModelMutationCurrent(lock, scope))
                return;
            if (saved)
                setPreferences(saved, scope);
            window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
            setError(null);
            onSelected?.();
        }
        catch (caught) {
            if (isModelMutationCurrent(lock, scope)) {
                setPreferences((current) => current
                    ? {
                        ...current,
                        reasoningEfforts: previousReasoningEfforts,
                        codexReasoningEffort: preferences.codexReasoningEffort,
                        claudeCodeReasoningEffort: preferences.claudeCodeReasoningEffort,
                    }
                    : current, scope);
                setError(caught instanceof Error
                    ? caught.message
                    : t("settings.agentModelPicker.errors.updateReasoning"));
            }
        }
        finally {
            endModelMutation(lock);
        }
    }, [
        activeAgent,
        activeAssistant,
        assistantWriteKeys,
        onSelected,
        pendingAgent,
        preferences,
        setPreferences,
        t,
    ]);
    const handleNativeClaudeCodeRuntimeChange = useCallback(async (enabled: boolean) => {
        if (!preferences || pendingAgent)
            return;
        const scope = captureModelScope();
        const lock = beginModelMutation(NATIVE_CLAUDE_CODE_RUNTIME_PENDING_TARGET);
        if (lock === null)
            return;
        const previous = preferences.useNativeClaudeCodeRuntime === true;
        setError(null);
        const patch = { useNativeClaudeCodeRuntime: enabled };
        setPreferences({ ...preferences, ...patch }, scope);
        try {
            const saved = await modelPreferences.set(patch, scope);
            if (!isModelMutationCurrent(lock, scope))
                return;
            if (saved)
                setPreferences(saved, scope);
            window.dispatchEvent(new CustomEvent("stella:local-model-preferences-changed"));
        }
        catch (caught) {
            if (isModelMutationCurrent(lock, scope)) {
                setPreferences((current) => current ? { ...current, useNativeClaudeCodeRuntime: previous } : current, scope);
                setError(caught instanceof Error
                    ? caught.message
                    : t("settings.agentModelPicker.errors.updateDirectRuntime", {
                        runtime: "Claude Code",
                    }));
            }
        }
        finally {
            endModelMutation(lock);
        }
    }, [pendingAgent, preferences, setPreferences, t]);
    const ready = preferences !== null &&
        (activeProviderSetting || modelDefaults !== undefined);
    const imagePreferences = preferences?.imageGeneration ?? DEFAULT_IMAGE_GENERATION;
    const voicePreferences = preferences?.realtimeVoice ?? DEFAULT_REALTIME_VOICE;
    const engineGovernsActiveTab = activeAssistant ||
        ASSISTANT_AGENT_KEYS.some((key) => key === activeAgent);
    const activeEngineModelId = getActiveEngineModelId(preferences);
    const current = activeImage
        ? imagePreferences.provider
        : activeVoice
            ? voicePreferences.provider
            : engineGovernsActiveTab && activeEngineModelId
                ? activeEngineModelId
                : activeAssistant
                    ? currentModelReference(overrides.orchestrator ?? overrides.general ?? "")
                    : currentModelReference(overrides[activeAgent] ?? "");
    const defaultLabel = activeProviderSetting
        ? "Stella"
        : !ready
            ? t("settings.agentModelPicker.default")
            : activeAssistant
                ? t("settings.agentModelPicker.stellaDefault")
                : getDefaultModelOptionLabel(canonicalAgentKey, defaultModelMap, resolvedDefaultModelMap, modelNamesById);
    const defaultModelId = resolvedDefaultModelMap[canonicalAgentKey] ??
        defaultModelMap[canonicalAgentKey] ??
        "";
    const currentLabel = activeProviderSetting
        ? (IMAGE_PROVIDER_OPTIONS.find((entry) => entry.key === current)?.label ??
            VOICE_PROVIDER_OPTIONS.find((entry) => entry.key === current)?.label ??
            "Stella")
        : ready
            ? current
                ? getModelPickerDisplayLabel(current, modelNamesById)
                : activeAssistant
                    ? getModelPickerDisplayLabel(defaultModelId, modelNamesById)
                    : defaultLabel
            : t("common.loading");
    const claudeCodeModelsWithCurrent = useMemo(() => {
        const models = claudeCodeModels ?? [];
        if (claudeCodeModels === null ||
            !selectedClaudeCodeModel ||
            models.some((model) => model.id === selectedClaudeCodeModel)) {
            return models;
        }
        // A saved Fable pick stays (the same pick runs Fable on a login whose plan includes it); here it runs on Opus.
        if (fableOnCredits && isClaudeFableModel(selectedClaudeCodeModel)) {
            const listed = claudeCodeCatalog.models?.find((model) => model.id === selectedClaudeCodeModel);
            return [
                ...models,
                {
                    id: selectedClaudeCodeModel,
                    label: listed?.displayName || "Fable",
                    description: t("settings.compactModelList.fableOnCredits"),
                },
            ];
        }
        return [
            ...models,
            {
                id: selectedClaudeCodeModel,
                label: selectedClaudeCodeModel,
                description: t("settings.compactModelList.unavailable"),
                unavailable: true,
            },
        ];
    }, [claudeCodeCatalog.models, claudeCodeModels, fableOnCredits, selectedClaudeCodeModel, t]);
    // Only the levels the selected model really runs at, the saved one shown as the level it runs at there.
    const reasoningLevels = reasoningLevelsForModel({
        engine: engineGovernsActiveTab ? committedEngine : "default",
        modelId: current,
        models: allModels,
        antigravityModels: destination.kind === "here" ? antigravityHere?.models : destination.antigravityModels,
    });
    const currentReasoningEffort = reasoningEffortRunsAt(normalizeReasoningEffortLevel(committedEngine === "codex_cli"
        ? preferences?.codexReasoningEffort
        : committedEngine === "claude_code_local"
            ? preferences?.claudeCodeReasoningEffort
            : activeAssistant
                ? (preferences?.reasoningEfforts?.orchestrator ??
                    preferences?.reasoningEfforts?.general)
                : preferences?.reasoningEfforts?.[activeAgent]), reasoningLevels);
    const reasoningEffortOptions = listReasoningEffortOptions(reasoningLevels);
    const reasoningDisabled = pendingAgent !== null ||
        (committedEngine === "codex_cli" &&
            chatGptConnection !== "connected" &&
            !planSignedInAt(destination, "chatgpt"));
    const currentBlock = modelBlockedAt(destination, current);
    const currentAnsweredElsewhere = currentBlock === "only-here" ||
        (currentBlock !== undefined && destination.kind === "cloud" && current.startsWith(`${ANTIGRAVITY_SECTION_KEY}/`));
    const reasoningControl = reasoningEffortOptions.length === 0 ? null : (<row {...s.agentModelPickerReasoning}>
        <Icon icon={withStroke(Icons.stella.Lightbulb, 1.75)} size={14} color={s.agentModelPickerReasoningIcon.color} />
        <Segmented id="agent-model-reasoning" size="sm" w="full" label={t("settings.modelPicker.reasoning.label")} value={currentReasoningEffort} disabled={reasoningDisabled} items={reasoningEffortOptions.map((option) => ({ value: option.id, label: t(option.labelKey) }))} onValueChange={(value) => void handleReasoningEffortSelect(value as typeof currentReasoningEffort)} />
      </row>);
    const claudeCodeSelectionControls = (<col {...s.agentModelPickerSelectedControls}>
        {reasoningControl}
        <row {...s.agentModelPickerEngineOptions}>
          <row title="Uses your installed Claude Code configuration, skills, and MCP servers instead of Stella's harness."><Switch id="agent-model-native-claude-code" label="Use Claude Code instead" checked={preferences?.useNativeClaudeCodeRuntime === true} disabled={!preferences || pendingAgent !== null} onCheckedChange={(checked) => void handleNativeClaudeCodeRuntimeChange(checked)} /></row>
        </row>
      </col>);
    const chatGptSelectionControls = (<col {...s.agentModelPickerSelectedControls}>
        {reasoningControl}
        {chatGptConnection === "connected" && !runsElsewhere ? (<ChatGptPlanInUse label={t("settings.agentModelPicker.chatGptPlanInUse")} manageLabel={t("settings.agentModelPicker.chatGptManageUsage")} />) : null}
      </col>);
    const handleExtraSectionExpanded = useCallback((key: string, expanded: boolean) => {
        if (key === CHATGPT_SECTION_KEY) {
            if (!expanded && oauthPendingProvider)
                void cancelPendingOAuth();
        }
        else if (key === CLAUDE_CODE_SECTION_KEY) {
            setClaudeCodeSectionOpen(expanded);
        }
    }, [cancelPendingOAuth, oauthPendingProvider]);
    const handleCatalogRefresh = useCallback(() => {
        migrationAttemptedRef.current = null;
        rediscoverLocalModels({ force: true });
        const jobs: Promise<unknown>[] = [refresh()];
        if (claudeCodeSectionOpen || committedEngine === "claude_code_local")
            jobs.push(claudeCodeCatalog.refresh());
        if (!onComputer && chatGptConnection === "connected")
            jobs.push(refreshChatGptAccountModels({ force: true }));
        void Promise.all(jobs);
    }, [chatGptConnection, claudeCodeCatalog, claudeCodeSectionOpen, committedEngine, onComputer, refresh, refreshChatGptAccountModels]);
    const restrictedStellaPicks = isRestrictedModelOverrideAudience(audience);
    const restrictedPlanLabel = audience ? getPlanLabel(audience) : null;
    // Free accounts and signed-out trials run on Stella's starter models; a paid plan's own pick isn't "Starter".
    const { isAuthenticated } = useAuthState();
    const starterTier = restrictedStellaPicks || (!isAuthenticated && !isSelfHostedServer());
    const tabItem = (key: string, label: string, title: string, isActive: boolean) => ({ value: key, label, title, isActive });
    const pickTab = (key: string) => {
        if (oauthPendingProvider) {
            void cancelPendingOAuth();
        }
        setActiveAgent(key);
    };
    const engineCatalogError = (onRetry: () => void) => (<row w="full" {...s.agentModelPickerLoadError}>
        <Notice size="sm" actions={[{ label: t("settings.modelPicker.retry"), onPress: onRetry, disabled: pendingAgent !== null }]}>{t("settings.modelPicker.loadFailed")}</Notice>
      </row>);
    return (<col {...s.agentModelPicker}>
      <row {...s.agentModelPickerHeader}>
          {(() => {
            const tabs = surface === "settings"
            ? [
                ...configurableAgents.map((agent) => tabItem(agent.key, agent.label, agent.desc, agent.key === activeAgent)),
                tabItem(IMAGE_TARGET, t("settings.agentModelPicker.tabs.image"), t("settings.agentModelPicker.tabs.imageTitle"), activeImage),
                ...(voiceVisible
                    ? [tabItem(VOICE_TARGET, t("settings.agentModelPicker.tabs.voice"), t("settings.agentModelPicker.tabs.voiceTitle"), activeVoice)]
                    : []),
            ]
            : [
                tabItem(ASSISTANT_TARGET, t("settings.agentModelPicker.tabs.assistant"), t("settings.agentModelPicker.tabs.assistantTitle"), activeAssistant),
                tabItem(IMAGE_TARGET, t("settings.agentModelPicker.tabs.image"), t("settings.agentModelPicker.tabs.imageTitle"), activeImage),
                ...(voiceVisible
                    ? [tabItem(VOICE_TARGET, t("settings.agentModelPicker.tabs.voice"), t("settings.agentModelPicker.tabs.voiceTitle"), activeVoice)]
                    : []),
            ];
            return <Segmented id="agent-model-picker-surface" role="tablist" size="sm" w={surface === "settings" ? undefined : "full"} label={t("settings.agentModelPicker.surfaceAriaLabel")} value={tabs.find((tab) => tab.isActive)?.value ?? ""} items={tabs.map(({ value, label, title }) => ({ value, label, title }))} disabled={pendingAgent !== null && !oauthPendingProvider} onValueChange={pickTab} />;
          })()}
        </row>

      <InAgentModelPicker.Provider value>
      <col {...s.agentModelPickerBody} scrollY={activeImage || activeVoice}>
        {pendingAgent === ENGINE_PENDING_TARGET && oauthPendingProvider ? (<row w="full" {...s.agentModelPickerConnectionRow} role="status">
            <text {...s.agentModelPickerConnection} pt={0} pb={0} px={0} shrink minW={0}>{t("settings.agentModelPicker.waitingForChatGpt")}</text>
            <Button variant="ghost" size="sm" onPress={() => void cancelPendingOAuth()}>{t("common.cancel")}</Button>
          </row>) : null}

        {activeImage ? (<ProviderOnlyPicker providers={imageProviderOptions} value={current || "stella"} onSelect={(key) => void handleImageProviderSelect(key)} disabled={!preferences || pendingAgent !== null} ariaLabel={t("settings.agentModelPicker.imageProviderAriaLabel")} />) : activeVoice ? (<>
            <ProviderOnlyPicker providers={voiceProviderOptions} value={current || "stella"} onSelect={(key) => void handleVoiceProviderSelect(key)} disabled={!preferences || pendingAgent !== null} ariaLabel={t("settings.agentModelPicker.voiceProviderAriaLabel")} />
            <VoiceCatalogPicker voiceProvider={voicePreferences.provider} selectedVoices={voicePreferences.voices} readAloudProvider={voicePreferences.readAloudProvider} onSelectVoice={(underlyingProvider, voiceId) => void handleVoiceSelect(underlyingProvider, voiceId)} onSelectReadAloudProvider={(provider) => void handleReadAloudProviderSelect(provider)} onSelectReadAloudVoice={(voiceId) => void handleReadAloudVoiceSelect(voiceId)} disabled={!preferences || pendingAgent !== null} />
          </>) : (<>
            {/* Where Stella works sits right above the picker, so only a note it can't show earns a line here. */}
            {destination.kind !== "here" && currentAnsweredElsewhere ? (<text w="full" {...sEnginePlace.enginePlaceLine} role="note">
                {t("settings.modelPlace.currentElsewhere", { place: destination.placeStart })}
              </text>) : null}
            <ProviderModelPanel destination={destination} value={current} defaultLabel={defaultLabel} currentLabel={currentLabel} groups={groups} disabled={!ready || pendingAgent !== null} restrictStellaPicks={restrictedStellaPicks} restrictedPlanLabel={restrictedPlanLabel} stellaNote={starterTier ? t("settings.modelPicker.starterNote") : null} plansLead={starterTier ? t("settings.modelPicker.plansLead") : null} ariaLabel={t("settings.agentModelPicker.assistantPickerAriaLabel")} onSelect={handleSelect} hideSelectedTitle hideDefaultRow selectedRowExtra={reasoningControl} collapsibleGroups activeSectionKey={activeSectionKey} focusSection={focusSection} hiddenProviders={HIDDEN_CATALOG_PROVIDERS} sectionOrder={SECTION_ORDER} onExtraSectionExpanded={handleExtraSectionExpanded} onRefresh={handleCatalogRefresh} catalogError={catalogError} refreshing={refreshing ||
                ((claudeCodeSectionOpen || committedEngine === "claude_code_local") &&
                    claudeCodeModelsLoading)} extraSections={[
                {
                    key: CLAUDE_CODE_SECTION_KEY,
                    label: "Claude Code",
                    brandKey: "anthropic",
                    badge: enginePlaceBadge(t, destination, "claude-code"),
                    selected: committedEngine === "claude_code_local",
                    content: () => (<EnginePlace destination={destination} plan="claude-code" selected={committedEngine === "claude_code_local"}>{claudeCodeCatalog.error && !claudeCodeModelsLoading
                        ? engineCatalogError(() => void claudeCodeCatalog.refresh())
                        : (<>
                        <EngineScopedModelList engineLabel="Claude Code" hideHead selectedRowExtra={claudeCodeSelectionControls} models={claudeCodeModelsWithCurrent} value={committedEngine === "claude_code_local"
                                ? selectedClaudeCodeModel
                                : ""} onSelect={(modelId) => void handleEngineModelSelect("claude_code_local", modelId)} loading={claudeCodeModelsLoading} disabled={!preferences || pendingAgent !== null}/>
                      </>)}</EnginePlace>),
                },
                {
                    key: ANTIGRAVITY_SECTION_KEY,
                    label: "Gemini",
                    brandKey: "antigravity",
                    badge: enginePlaceBadge(t, destination, "antigravity"),
                    selected: current.startsWith(`${ANTIGRAVITY_SECTION_KEY}/`),
                    content: () => (<AntigravityModelSection destination={destination} computers={computers} selected={current.startsWith(`${ANTIGRAVITY_SECTION_KEY}/`)}>
                        {(models) => (<EngineScopedModelList engineLabel="Gemini" hideHead selectedRowExtra={reasoningControl} models={antigravityRows(models)} value={current.startsWith(`${ANTIGRAVITY_SECTION_KEY}/`) ? antigravityModelInUse(current.slice(ANTIGRAVITY_SECTION_KEY.length + 1), models) : ""} onSelect={(modelId) => void handleSelect(`${ANTIGRAVITY_SECTION_KEY}/${modelId}`)} disabled={!preferences || pendingAgent !== null}/>)}
                      </AntigravityModelSection>),
                },
                {
                    key: CHATGPT_SECTION_KEY,
                    label: "ChatGPT",
                    brandKey: "openai",
                    badge: enginePlaceBadge(t, destination, "chatgpt"),
                    selected: committedEngine === "codex_cli",
                    content: () => (<EnginePlace destination={destination} plan="chatgpt" selected={committedEngine === "codex_cli"}>
                        {chatGptDisplayModels.length === 0 ? (<text w="full" {...s.agentModelPickerConnection} role="status">
                            {t("settings.agentModelPicker.noChatGptModels")}
                          </text>) : chatGptRoutedNotice ? (<text w="full" {...s.agentModelPickerConnection} role="status">
                            {chatGptRoutedNotice}
                          </text>) : null}
                        <EngineScopedModelList engineLabel="ChatGPT" hideHead selectedRowExtra={chatGptSelectionControls} models={chatGptDisplayModels} value={committedEngine === "codex_cli" ? selectedChatGptModel : ""} onSelect={(modelId) => void handleEngineModelSelect("codex_cli", modelId)} emptyMessage={null} disabled={!preferences ||
                            pendingAgent !== null}/>
                      </EnginePlace>),
                },
            ]} />
          </>)}

      </col>
      </InAgentModelPicker.Provider>

    </col>);
}
