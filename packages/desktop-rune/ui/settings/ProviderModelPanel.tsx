import { useViewport } from "../kit/viewport";
import { BrandIcon, Button, ConfirmDialog, DropdownMenu, Icon, IconButton, Icons, MenuRadioItem, TextField, focusRingFor, withStroke } from "../kit";
import { useTokens } from "../theme";
import { useProviderModelPicker } from "./ProviderModelPicker.styles";
import { useAgentModelPicker } from "./AgentModelPicker.styles";
import { InAgentModelPicker } from "./model-picker-scope";
import { useEnginePlace } from "../global/execution-placement/engine-place.styles";
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { readEngineModelFavorites, sortByFavorites, toggleEngineModelFavorite, } from "@/features/workspace-display/engine-model-favorites";
import {
  getStellaResolvedModelName,
  searchCatalogModels,
  type CatalogModel,
  type ProviderGroup,
} from "@/global/settings/lib/model-catalog";
import {
  compareProviderRailOrder,
  LLM_PROVIDERS,
  isApiKeyOnlyPlaceholder,
  type LlmProviderEntry,
} from "@/global/settings/lib/llm-providers";
import { findApiKey, findOauthCredential, useLlmCredentials, } from "@/global/settings/hooks/use-llm-credentials";
import { loadProviderModelLists } from "@/global/settings/hooks/use-model-catalog";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useAccountProviders } from "@/features/cloud/cloud-engines-api";
import { backendClient } from "@/platform/backend/backend-client";
import { providerOnlyHere, type ModelDestination } from "@/features/execution-placement/use-model-destination";
import { useT } from "@/shared/i18n";
import { DEFAULT_REASONING_EFFORT, REASONING_EFFORT_LEVELS, type ReasoningEffortLevel, } from "@stella/contracts/reasoning-effort";
import { DEFAULT_LOCAL_MODEL_BASE_URL, localModelId as storedLocalModelId } from "@stella/contracts/local-model";
export type ReasoningEffort = ReasoningEffortLevel;

const REASONING_OPTIONS: ReadonlyArray<{
  id: ReasoningEffort;
  labelKey: string;
}> = REASONING_EFFORT_LEVELS.map((id) => ({
    id,
    labelKey: `settings.modelPicker.reasoning.${id}`,
}));
const STELLA_PROVIDER_KEY = "stella";
const LOCAL_PROVIDER_KEY = "local";
const DEFAULT_TARGET = "__default__";
const DEFAULT_LOCAL_BASE_URL = DEFAULT_LOCAL_MODEL_BASE_URL;
const SEARCH_MODELS_PER_SECTION = 15;
/** The model's own name in a stored local model id (`<encoded server URL>/<name>` or just `<name>`). */
const localModelName = (stored: string): string => {
    const slash = stored.indexOf("/");
    return slash > 0 && /^https?%3A/i.test(stored.slice(0, slash)) ? stored.slice(slash + 1) : stored;
};
export type ProviderTab = {
  key: string;
  label: string;
  models: CatalogModel[];
  llmEntry: LlmProviderEntry | undefined;
  runtimeManaged: boolean;
  runtimeManagedAuth: boolean;
  runtimeCredentialless: boolean;
};

type HeaderActionDescriptor = {
  connect: {
    label: string;
    onClick: () => void;
    disabled: boolean | undefined;
  } | null;
  signOut: {
    armed: boolean | undefined;
    disabled: boolean | undefined;
    label: string;
    title: string;
    onClick: () => void;
  } | null;
};

export type ProviderModelExtraSection = {
  key: string;
  label: string;
  brandKey?: string;
  badge?: string;
  selected?: boolean;
  content: () => ReactNode;
};

export interface ProviderModelPanelProps {
  value: string;
  defaultLabel: string;
  currentLabel: string;
  groups: readonly ProviderGroup[];
  onSelect: (value: string, anchor?: HTMLElement) => void;
  disabled?: boolean;
  reasoningEffort?: ReasoningEffort;
  onSelectReasoning?: (modelId: string, effort: ReasoningEffort) => void;
  restrictStellaPicks?: boolean;
  restrictedPlanLabel?: string | null;
  ariaLabel?: string;
  hideDefaultRow?: boolean;
  selectedHeaderKicker?: string;
  hideSelectedTitle?: boolean;
  hideSearch?: boolean;
  hideSelectionCheck?: boolean;
  disableNonStellaProviders?: boolean;
  disabledProviderReason?: string;
  hideProviderLabel?: boolean;
  visibleProviders?: readonly string[];
  hiddenProviders?: readonly string[];
  favoriteScope?: string;
  hideGroupHead?: boolean;
  headerActionsTarget?: (descriptor: HeaderActionDescriptor | null) => void;
  authOpenRequest?: number;
  onRequestSearchClose?: () => void;
  collapsibleGroups?: boolean;
  activeSectionKey?: string | null;
  focusSection?: { section: string; seq: number } | null;
  extraSections?: readonly ProviderModelExtraSection[];
  sectionOrder?: readonly string[] | null;
  /** A plain word after Stella's own group label (its tier, e.g. "Starter"). */
  stellaNote?: string | null;
  /** One quiet line over the first plan section (Claude Code, ChatGPT, Gemini) while nothing is searched. */
  plansLead?: string | null;
  onExtraSectionExpanded?: (sectionKey: string, open: boolean) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  catalogError?: string | null;
  selectedRowExtra?: ReactNode;
  destination?: ModelDestination;
}

const normalizeResolvedModelId = (modelId: string): string => modelId.trim().replace(/^stella\//, "").toLowerCase();
const resolvedModelIdentity = (model: CatalogModel): string => normalizeResolvedModelId(model.upstreamModel || getStellaResolvedModelName(model));
const modelMatchesDefault = (model: CatalogModel, defaultModel: string): boolean => Boolean(defaultModel) &&
    (model.id === defaultModel ||
        resolvedModelIdentity(model) === normalizeResolvedModelId(defaultModel) ||
        getStellaResolvedModelName(model).trim().toLowerCase() ===
            defaultModel.trim().toLowerCase());
const dedupeStellaModels = (models: readonly CatalogModel[], selectedModelId: string): CatalogModel[] => {
    const byResolvedModel = new Map<string, CatalogModel>();
    for (const model of models) {
        const identity = resolvedModelIdentity(model);
        const existing = byResolvedModel.get(identity);
        if (!existing ||
            model.id === selectedModelId ||
            (existing.id !== selectedModelId &&
                existing.allowedForAudience === false &&
                model.allowedForAudience !== false)) {
            byResolvedModel.set(identity, model);
        }
    }
    return Array.from(byResolvedModel.values());
};
export const providerUsesRuntimeManagedAuth = (tab: Pick<ProviderTab, "runtimeManagedAuth" | "runtimeCredentialless">): boolean => tab.runtimeManagedAuth || tab.runtimeCredentialless;
export function buildProviderTabs(groups: readonly ProviderGroup[], visibleProviders?: readonly string[], hiddenProviders?: readonly string[]): ProviderTab[] {
    const tabs = new Map<string, ProviderTab>();
    for (const entry of LLM_PROVIDERS) {
        if (visibleProviders && !visibleProviders.includes(entry.key)) {
            continue;
        }
        if (hiddenProviders?.includes(entry.key)) {
            continue;
        }
        tabs.set(entry.key, {
            key: entry.key,
            label: entry.label,
            models: [],
            llmEntry: entry,
            runtimeManaged: false,
            runtimeManagedAuth: false,
            runtimeCredentialless: false,
        });
    }
    for (const group of groups) {
        if (visibleProviders && !visibleProviders.includes(group.provider)) {
            continue;
        }
        if (hiddenProviders?.includes(group.provider)) {
            continue;
        }
        const models = group.models;
        tabs.set(group.provider, {
            key: group.provider,
            label: group.providerName,
            models,
            llmEntry: LLM_PROVIDERS.find((entry) => entry.key === group.provider),
            runtimeManaged: group.runtimeManaged,
            runtimeManagedAuth: group.runtimeManagedAuth,
            runtimeCredentialless: group.runtimeCredentialless,
        });
    }
    return Array.from(tabs.values()).sort((a, b) => compareProviderRailOrder(a.key, b.key, a.label, b.label));
}
export function ProviderModelPanel({ value, defaultLabel, currentLabel, groups, onSelect, disabled = false, reasoningEffort, onSelectReasoning, restrictStellaPicks = false, restrictedPlanLabel, ariaLabel, hideDefaultRow = false, selectedHeaderKicker, hideSelectedTitle = false, hideSearch = false, hideSelectionCheck = false, disableNonStellaProviders = false, disabledProviderReason, hideProviderLabel = false, visibleProviders, hiddenProviders, favoriteScope, hideGroupHead = false, headerActionsTarget, authOpenRequest = 0, onRequestSearchClose, collapsibleGroups = false, activeSectionKey = null, focusSection = null, extraSections = [], sectionOrder = null, stellaNote = null, plansLead = null, onExtraSectionExpanded, onRefresh, refreshing = false, catalogError = null, selectedRowExtra = null, destination, }: ProviderModelPanelProps) {
  const s = useProviderModelPicker();
    const focusRing = focusRingFor(useTokens());
  const sAgent = useAgentModelPicker();
  const inAgentPicker = useContext(InAgentModelPicker);
  const pickerH = useViewport((_, h) => Math.min(480, Math.max(360, h * 0.6)), !inAgentPicker);
  const sEnginePlace = useEnginePlace();
    const t = useT();
    const credentials = useLlmCredentials();
    const { isAuthenticated } = useAuthState();
    const accountProviders = useAccountProviders(isAuthenticated);
    const accountConnected = useMemo(() => new Set((accountProviders?.providers ?? [])
        .filter((provider) => provider.connection?.status === "ok")
        .map((provider) => provider.id)), [accountProviders]);
    const accountCatalog = useMemo(() => new Set((accountProviders?.providers ?? []).map((provider) => provider.id)), [accountProviders]);
    const accountHolds = useMemo(() => new Set((accountProviders?.providers ?? [])
        .filter((provider) => provider.connection !== null)
        .map((provider) => provider.id)), [accountProviders]);
    const savesToAccount = isAuthenticated && accountCatalog.size > 0;
    const cancelOAuth = credentials.cancelOAuth;
    // Another computer's chat lists only the providers that computer is signed in to.
    const linkedProviders = destination?.kind === "device" && destination.linked ? (destination.accountProviders ?? new Set<string>()) : null;
    const shownProviders = useMemo(() => (linkedProviders
        ? [...linkedProviders].filter((provider) => !visibleProviders || visibleProviders.includes(provider))
        : visibleProviders), [linkedProviders, visibleProviders]);
    const tabs = useMemo(() => buildProviderTabs(groups, shownProviders, hiddenProviders), [groups, hiddenProviders, shownProviders]);
    const [favorites, setFavorites] = useState<string[]>(() => favoriteScope ? readEngineModelFavorites(favoriteScope) : []);
    const favoritesSet = useMemo(() => new Set(favorites), [favorites]);
    const apiKeysByProvider = useMemo(() => {
        const map = new Map<string, (typeof credentials.apiKeys)[number]>();
        for (const entry of credentials.apiKeys) {
            if (entry.status === "active" && !map.has(entry.provider))
                map.set(entry.provider, entry);
        }
        return map;
    }, [credentials.apiKeys]);
    const oauthCredsByProvider = useMemo(() => {
        const map = new Map<string, (typeof credentials.oauthCredentials)[number]>();
        for (const entry of credentials.oauthCredentials) {
            if (entry.status === "active" && !map.has(entry.provider))
                map.set(entry.provider, entry);
        }
        return map;
    }, [credentials.oauthCredentials]);
    const oauthProvidersByProvider = useMemo(() => {
        const map = new Map<string, (typeof credentials.oauthProviders)[number]>();
        for (const entry of credentials.oauthProviders) {
            if (!map.has(entry.provider))
                map.set(entry.provider, entry);
        }
        return map;
    }, [credentials.oauthProviders]);
    const disabledProviderSet = useMemo(() => new Set(disableNonStellaProviders
        ? tabs
            .map((tab) => tab.key)
            .filter((key) => key !== STELLA_PROVIDER_KEY)
        : []), [disableNonStellaProviders, tabs]);
    const [query, setQuery] = useState("");
    const deferredQuery = useDeferredValue(query);
    const [expandedSearchSections, setExpandedSearchSections] = useState<Set<string>>(() => new Set());
    const [prevDeferredQuery, setPrevDeferredQuery] = useState(deferredQuery);
    if (prevDeferredQuery !== deferredQuery) {
        setPrevDeferredQuery(deferredQuery);
        if (expandedSearchSections.size > 0)
            setExpandedSearchSections(new Set());
    }
    const searchInputId = `model-picker-search-${useId()}`;
    const searchVisible = !hideSearch;
    useEffect(() => {
        if (searchVisible)
            void stella.engine.focus(searchInputId);
    }, [searchVisible, searchInputId]);
    const [expandedProvider, setExpandedProvider] = useState<string | null>(null);
    const [draftKey, setDraftKey] = useState("");
    const [savingProvider, setSavingProvider] = useState<string | null>(null);
    const [oauthProvider, setOauthProvider] = useState<string | null>(null);
    const oauthAttemptRef = useRef<{ provider: string; cancelled: boolean } | null>(null);
    const [authError, setAuthError] = useState<string | null>(null);
    const [customModelId, setCustomModelId] = useState("");
    const [localBaseUrl, setLocalBaseUrl] = useState(DEFAULT_LOCAL_BASE_URL);
    const [localModelId, setLocalModelId] = useState("");
    const sections = useMemo(() => {
        const trimmed = hideSearch ? "" : deferredQuery.trim();
        const trimmedLower = trimmed.toLowerCase();
        const result: Array<{ tab: ProviderTab; models: CatalogModel[] }> = [];
        for (const tab of tabs) {
            const searched = trimmed
                ? searchCatalogModels(tab.models, trimmed)
                : tab.models;
            const sorted = favoriteScope
                ? sortByFavorites(searched, favorites)
                : searched;
            let visibleModels = tab.key === STELLA_PROVIDER_KEY
                ? dedupeStellaModels(sorted, value)
                : sorted;
            if (tab.key !== STELLA_PROVIDER_KEY &&
                value.startsWith(`${tab.key}/`) &&
                !tab.models.some((model) => model.id === value) &&
                (!trimmed ||
                    value.toLowerCase().includes(trimmedLower))) {
                const customSlug = value.slice(tab.key.length + 1);
                const customModel: CatalogModel = {
                    id: value,
                    name: tab.key === LOCAL_PROVIDER_KEY ? localModelName(customSlug) : customSlug,
                    provider: tab.key,
                    providerName: tab.label,
                    modelId: customSlug,
                    source: "local",
                };
                visibleModels = [customModel, ...visibleModels];
            }
            if (trimmed && visibleModels.length === 0)
                continue;
            result.push({ tab, models: visibleModels });
        }
        return result;
    }, [tabs, favoriteScope, favorites, hideSearch, deferredQuery, value]);
    const toggleFavorite = useCallback((modelId: string) => {
        if (!favoriteScope)
            return;
        setFavorites(toggleEngineModelFavorite(favoriteScope, modelId));
    }, [favoriteScope]);
    const [openSections, setOpenSections] = useState<Set<string>>(() => new Set(activeSectionKey ? [activeSectionKey] : []));
    useEffect(() => {
        if (!activeSectionKey)
            return;
        setOpenSections((current) => {
            if (current.has(activeSectionKey))
                return current;
            const next = new Set(current);
            next.add(activeSectionKey);
            return next;
        });
    }, [activeSectionKey]);
    const toggleSection = useCallback((sectionKey: string) => {
        setOpenSections((current) => {
            const next = new Set(current);
            if (next.has(sectionKey)) {
                next.delete(sectionKey);
            }
            else {
                next.add(sectionKey);
            }
            return next;
        });
    }, []);
    // A provider's model list is fetched only once its section is open here, never before.
    const showsAnotherComputer = linkedProviders !== null;
    const openProviderKeys = tabs
        .filter((tab) => tab.key !== STELLA_PROVIDER_KEY && (!collapsibleGroups || openSections.has(tab.key)))
        .map((tab) => tab.key)
        .join(",");
    useEffect(() => {
        if (showsAnotherComputer || !openProviderKeys)
            return;
        void loadProviderModelLists(openProviderKeys.split(","));
    }, [openProviderKeys, showsAnotherComputer]);
    const [providerListsRefreshing, setProviderListsRefreshing] = useState(false);
    const listsRefreshing = refreshing || providerListsRefreshing;
    const handleRefresh = useMemo(() => onRefresh
        ? () => {
            onRefresh();
            if (showsAnotherComputer || !openProviderKeys)
                return;
            setProviderListsRefreshing(true);
            void loadProviderModelLists(openProviderKeys.split(","), { force: true })
                .finally(() => setProviderListsRefreshing(false));
        }
        : undefined, [onRefresh, openProviderKeys, showsAnotherComputer]);
    const extraSectionKeys = extraSections.map((extra) => extra.key).join("\0");
    const reportedOpenExtrasRef = useRef<Set<string>>(new Set());
    useEffect(() => {
        if (!onExtraSectionExpanded)
            return;
        const reported = reportedOpenExtrasRef.current;
        for (const key of extraSectionKeys ? extraSectionKeys.split("\0") : []) {
            const open = openSections.has(key);
            if (open === reported.has(key))
                continue;
            if (open)
                reported.add(key);
            else
                reported.delete(key);
            onExtraSectionExpanded(key, open);
        }
    }, [extraSectionKeys, onExtraSectionExpanded, openSections]);
    const handlePick = useCallback((modelId: string, anchor?: HTMLElement) => {
        if (disabled)
            return;
        onSelect(modelId === DEFAULT_TARGET ? "" : modelId, anchor);
    }, [disabled, onSelect]);
    const cancelPendingOAuth = useCallback(async (providerKey?: string | null) => {
        const attempt = oauthAttemptRef.current;
        if (!attempt || (providerKey && attempt.provider !== providerKey))
            return;
        attempt.cancelled = true;
        setOauthProvider((current) => current === attempt.provider ? null : current);
        await cancelOAuth(attempt.provider);
    }, [cancelOAuth]);
    const toggleExpanded = useCallback((providerKey: string | null) => {
        const pendingProvider = oauthAttemptRef.current?.provider;
        if (pendingProvider && pendingProvider !== providerKey) {
            void cancelPendingOAuth(pendingProvider);
        }
        setExpandedProvider(providerKey);
        if (providerKey && collapsibleGroups) {
            setOpenSections((current) => current.has(providerKey)
                ? current
                : new Set(current).add(providerKey));
        }
        setDraftKey("");
        setAuthError(null);
    }, [cancelPendingOAuth, collapsibleGroups]);
    useEffect(() => () => {
        const attempt = oauthAttemptRef.current;
        if (attempt) {
            attempt.cancelled = true;
            void cancelOAuth(attempt.provider);
        }
    }, [cancelOAuth]);
    useEffect(() => {
        const pendingProvider = oauthAttemptRef.current?.provider;
        if (pendingProvider && !tabs.some((tab) => tab.key === pendingProvider)) {
            void cancelPendingOAuth(pendingProvider);
        }
    }, [cancelPendingOAuth, tabs]);
    const [signOutConfirm, setSignOutConfirm] = useState<{ key: string; label: string } | null>(null);
    const [signingOut, setSigningOut] = useState<string | null>(null);
    const handleSignOut = useCallback((providerKey: string, label: string) => setSignOutConfirm({ key: providerKey, label }), []);
    const performSignOut = useCallback(async (providerKey: string) => {
        setSigningOut(providerKey);
        try {
            if (accountHolds.has(providerKey)) {
                await backendClient.call("providers.remove", { provider: providerKey });
            }
            if (findApiKey(credentials.apiKeys, providerKey)) {
                await credentials.removeApiKey(providerKey);
            }
            if (findOauthCredential(credentials.oauthCredentials, providerKey)) {
                await credentials.logoutOAuth(providerKey);
            }
        }
        finally {
            setSigningOut(null);
        }
    }, [accountHolds, credentials.apiKeys, credentials.oauthCredentials, credentials.logoutOAuth, credentials.removeApiKey]);
    const handleSaveKey = useCallback(async (providerKey: string, label: string) => {
        const trimmed = draftKey.trim();
        if (!trimmed)
            return;
        setSavingProvider(providerKey);
        setAuthError(null);
        try {
            let accountError: string | null = null;
            if (savesToAccount && accountCatalog.has(providerKey)) {
                try {
                    await backendClient.call("providers.setApiKey", { provider: providerKey, apiKey: trimmed });
                }
                catch (caught) {
                    if ((caught as { reason?: unknown } | null)?.reason === "invalid_api_key") {
                        setAuthError(t("settings.modelPicker.errors.accountKeyRejected", { provider: label }));
                        return;
                    }
                    accountError = caught instanceof Error ? caught.message : "";
                }
            }
            await credentials.saveApiKey(providerKey, label, trimmed);
            setDraftKey("");
            if (accountError !== null) {
                setAuthError(t("settings.modelPicker.errors.accountSaveFailed"));
                return;
            }
            setExpandedProvider(null);
        }
        catch (caught) {
            setAuthError(caught instanceof Error
                ? caught.message
                : t("settings.modelPicker.errors.saveApiKey"));
        }
        finally {
            setSavingProvider(null);
        }
    }, [accountCatalog, credentials, draftKey, savesToAccount, t]);
    const handleLoginOAuth = useCallback(async (providerKey: string) => {
        const previousAttempt = oauthAttemptRef.current;
        if (previousAttempt) {
            await cancelPendingOAuth(previousAttempt.provider);
        }
        const attempt = { provider: providerKey, cancelled: false };
        oauthAttemptRef.current = attempt;
        setOauthProvider(providerKey);
        setAuthError(null);
        try {
            await credentials.loginOAuth(providerKey);
            if (!attempt.cancelled) {
                setExpandedProvider(null);
            }
        }
        catch (caught) {
            if (!attempt.cancelled) {
                setAuthError(caught instanceof Error
                    ? caught.message
                    : t("settings.modelPicker.errors.oauthLogin"));
            }
        }
        finally {
            if (oauthAttemptRef.current === attempt) {
                oauthAttemptRef.current = null;
                setOauthProvider(null);
            }
        }
    }, [cancelPendingOAuth, credentials, t]);
    const handleSubmitCustomModel = useCallback((provider: string) => {
        const trimmed = customModelId.trim();
        if (!trimmed)
            return;
        onSelect(trimmed.startsWith(`${provider}/`) ? trimmed : `${provider}/${trimmed}`);
    }, [onSelect, customModelId]);
    const handleSubmitLocal = useCallback(() => {
        const modelId = localModelId.trim();
        if (!modelId)
            return;
        const baseUrl = localBaseUrl.trim() || DEFAULT_LOCAL_BASE_URL;
        const name = modelId.startsWith(`${LOCAL_PROVIDER_KEY}/`)
            ? modelId.slice(LOCAL_PROVIDER_KEY.length + 1)
            : modelId;
        onSelect(`${LOCAL_PROVIDER_KEY}/${storedLocalModelId(baseUrl, name)}`);
    }, [localBaseUrl, localModelId, onSelect]);
    const expandedProviderRef = useRef(expandedProvider);
    expandedProviderRef.current = expandedProvider;
    const handleModelRowPick = useCallback((modelId: string, providerKey: string, requiresAuth: boolean, anchor?: HTMLElement) => {
        if (requiresAuth) {
            toggleExpanded(expandedProviderRef.current === providerKey ? null : providerKey);
            return;
        }
        handlePick(modelId, anchor);
    }, [handlePick, toggleExpanded]);
    const trimmedQuery = deferredQuery.trim();
    const isDefaultSelected = !value;
    const inlineProviderActions = searchVisible && hideSelectedTitle && hideProviderLabel && tabs.length === 1;
    const renderSearchBar = () => (<row w="full" grow={1} shrink minW={0} opacity={disabled ? 0.45 : undefined}>
        <TextField id={searchInputId} icon={Icons.stella.Search} value={query} onValueChange={setQuery} onEscape={() => {
            setQuery("");
            onRequestSearchClose?.();
        }} placeholder={t("settings.modelPicker.searchPlaceholder")} label={t("settings.modelPicker.searchAriaLabel")} hideLabel readOnly={disabled} trailing={onRequestSearchClose ? (<IconButton icon={Icons.stella.X} size="sm" label={t("settings.modelPicker.closeSearch")} onPress={() => {
                setQuery("");
                onRequestSearchClose();
            }} />) : null} />
      </row>);
    const getSectionContext = (tab: ProviderTab) => {
        const isStella = tab.key === STELLA_PROVIDER_KEY;
        const isLocal = tab.key === LOCAL_PROVIDER_KEY;
        const isOpenRouter = tab.key === "openrouter";
        const apiKey = apiKeysByProvider.get(tab.key);
        const oauthCred = oauthCredsByProvider.get(tab.key);
        const oauthEntry = oauthProvidersByProvider.get(tab.key);
        const llmEntry = tab.llmEntry ??
            (!isStella
                ? {
                    key: tab.key,
                    label: tab.label,
                    placeholder: t("settings.modelPicker.apiKeyPlaceholder"),
                }
                : undefined);
        // Another computer's providers (its chat, over the device link) are signed in there: each
        // listed one is connected, and keys and sign-ins are added or removed on that computer.
        const linked = destination?.kind === "device" && destination.linked === true;
        const localCredential = !linked && (Boolean(apiKey) || Boolean(oauthCred));
        const onAccount = !isStella && !linked && !localCredential && accountConnected.has(tab.key);
        const connected = isStella || linked || localCredential || onAccount;
        const usesRuntimeManagedAuth = providerUsesRuntimeManagedAuth(tab);
        const requiresAuth = !isStella &&
            !isLocal &&
            !usesRuntimeManagedAuth &&
            !connected &&
            Boolean(llmEntry);
        const supportsApiKey = Boolean(llmEntry) &&
            !isApiKeyOnlyPlaceholder(llmEntry?.placeholder ?? "");
        const supportsOAuth = Boolean(oauthEntry);
        const onlyHere = Boolean(destination) && !requiresAuth && providerOnlyHere(destination!, tab.key);
        const sectionDisabled = disabled || onlyHere || disabledProviderSet.has(tab.key);
        const removable = !linked && (Boolean(apiKey) || Boolean(oauthCred) || (isAuthenticated && accountHolds.has(tab.key)));
        const armed = signOutConfirm?.key === tab.key;
        const isSigningOut = signingOut === tab.key;
        const expanded = expandedProvider === tab.key;
        const acceptsModelId = !isStella && !isLocal && !linked;
        const hasCustomInputs = !linked && (isLocal || acceptsModelId);
        const keyToAccount = savesToAccount && accountCatalog.has(tab.key);
        const authDescription = supportsOAuth && supportsApiKey
            ? t(keyToAccount ? "settings.modelPicker.authHint.bothAccount" : "settings.modelPicker.authHint.both")
            : supportsOAuth
                ? t("settings.modelPicker.authHint.oauth")
                : t(keyToAccount ? "settings.modelPicker.authHint.apiKeyAccount" : "settings.modelPicker.authHint.apiKey");
        return {
            tab,
            isStella,
            isLocal,
            isOpenRouter,
            acceptsModelId,
            llmEntry,
            requiresAuth,
            supportsApiKey,
            supportsOAuth,
            sectionDisabled,
            removable,
            armed,
            isSigningOut,
            expanded,
            hasCustomInputs,
            authDescription,
            onAccount,
            onlyHere,
        };
    };
    const renderGroupActions = ({ tab, requiresAuth, supportsOAuth, sectionDisabled, removable, armed, isSigningOut, expanded, hasCustomInputs, }: ReturnType<typeof getSectionContext>) => (<>
        {requiresAuth || hasCustomInputs ? (<Button size="sm" expanded={expanded} onPress={() => toggleExpanded(expanded ? null : tab.key)} disabled={sectionDisabled}>
            {expanded
                ? t("settings.modelPicker.actions.cancel")
                : !requiresAuth
                    ? t("settings.modelPicker.actions.custom")
                    : supportsOAuth
                        ? t("settings.modelPicker.actions.signIn")
                        : t("settings.modelPicker.actions.addKey")}
          </Button>) : null}
        {!requiresAuth && removable ? (<IconButton icon={withStroke(Icons.stella.LogOut, 1.75)} size="sm" label={t("settings.modelPicker.signOut.ariaLabel", { provider: tab.label })} active={armed} busy={isSigningOut} disabled={isSigningOut} onPress={() => handleSignOut(tab.key, tab.label)} />) : null}
      </>);
    const liftActionsToHeader = Boolean(headerActionsTarget) && tabs.length === 1;
    const section = tabs.length === 1 ? getSectionContext(tabs[0]) : null;
    useEffect(() => {
        if (!authOpenRequest || !section?.requiresAuth)
            return;
        setAuthError(null);
        setDraftKey("");
        setExpandedProvider(section.tab.key);
    }, [authOpenRequest, section?.requiresAuth, section?.tab.key]);
    const focusTab = focusSection ? tabs.find((tab) => tab.key === focusSection.section) : undefined;
    const focusNeedsKey = focusTab ? getSectionContext(focusTab).requiresAuth : false;
    const handledFocusRef = useRef(0);
    useEffect(() => {
        if (!focusSection || !focusTab || handledFocusRef.current === focusSection.seq)
            return;
        handledFocusRef.current = focusSection.seq;
        const key = focusTab.key;
        setOpenSections((current) => current.has(key) ? current : new Set(current).add(key));
        if (focusNeedsKey) {
            setAuthError(null);
            setDraftKey("");
            setExpandedProvider(key);
        }
        requestAnimationFrame(() => {
            document
                .querySelector(`.model-picker-group[data-section="${CSS.escape(key)}"]`)
                ?.scrollIntoView({ block: "nearest" });
        });
    }, [focusSection, focusTab, focusNeedsKey]);
    const { requiresAuth: liftedRequiresAuth, supportsOAuth: liftedSupportsOAuth, expanded: liftedExpanded, sectionDisabled: liftedSectionDisabled, removable: liftedRemovable, armed: liftedArmed, isSigningOut: liftedIsSigningOut, hasCustomInputs: liftedHasCustomInputs, } = section ?? {};
    const liftedTabKey = section?.tab.key;
    const liftedTabLabel = section?.tab.label;
    const liftedDescriptor = useMemo(() => {
        if (!liftedTabKey)
            return null;
        const connect = liftedRequiresAuth || liftedHasCustomInputs
            ? {
                label: liftedExpanded
                    ? t("settings.modelPicker.actions.cancel")
                    : liftedRequiresAuth
                        ? liftedSupportsOAuth
                            ? t("settings.modelPicker.actions.signIn")
                            : t("settings.modelPicker.actions.addKey")
                        : t("settings.modelPicker.actions.custom"),
                onClick: () => toggleExpanded(liftedExpanded ? null : liftedTabKey),
                disabled: liftedSectionDisabled,
            }
            : null;
        const signOut = liftedRemovable
            ? {
                armed: liftedArmed,
                disabled: liftedIsSigningOut,
                label: t("settings.modelPicker.signOut.ariaLabel", { provider: liftedTabLabel ?? "" }),
                title: t("settings.modelPicker.signOut.ariaLabel", { provider: liftedTabLabel ?? "" }),
                onClick: () => handleSignOut(liftedTabKey, liftedTabLabel ?? ""),
            }
            : null;
        return connect || signOut ? { connect, signOut } : null;
    }, [handleSignOut, liftedArmed, liftedExpanded, liftedHasCustomInputs, liftedIsSigningOut, liftedRemovable, liftedRequiresAuth, liftedSectionDisabled, liftedSupportsOAuth, liftedTabKey, liftedTabLabel, t, toggleExpanded]);
    useEffect(() => {
        if (!headerActionsTarget || tabs.length !== 1)
            return undefined;
        headerActionsTarget(liftedDescriptor);
        return () => headerActionsTarget(null);
    }, [headerActionsTarget, liftedDescriptor, tabs.length]);
    const renderSearch = renderSearchBar;
    const renderSection = (tab: ProviderTab, models: CatalogModel[]) => {
        const section = getSectionContext(tab);
        const { isStella, isLocal, isOpenRouter, acceptsModelId, llmEntry, requiresAuth, supportsApiKey, supportsOAuth, sectionDisabled, expanded, authDescription, } = section;
        const restrictThisStella = isStella && restrictStellaPicks;
        const resolveDefaultToModel = isStella &&
            (hideDefaultRow ||
                (hideSelectedTitle &&
                    visibleProviders?.length === 1 &&
                    visibleProviders[0] === STELLA_PROVIDER_KEY));
        const showDefaultRow = !resolveDefaultToModel && isStella && !trimmedQuery;
        const showGroupHead = collapsibleGroups ||
            (!hideGroupHead &&
                !inlineProviderActions &&
                !liftActionsToHeader &&
                (!hideProviderLabel || requiresAuth || section.hasCustomInputs || section.removable));
        const open = !collapsibleGroups || Boolean(trimmedQuery) || openSections.has(tab.key);
        const sectionHoldsSelection = isStella
            ? isDefaultSelected || (value ?? "").startsWith("stella/")
            : models.some((model) => model.id === value);
        const searchCap = Boolean(trimmedQuery) && !expandedSearchSections.has(tab.key) && models.length > SEARCH_MODELS_PER_SECTION;
        let renderedModels = models;
        if (searchCap) {
            const sliced = models.slice(0, SEARCH_MODELS_PER_SECTION);
            if (!isDefaultSelected && value && !sliced.some((m) => m.id === value)) {
                const match = models.find((m) => m.id === value);
                if (match) sliced.push(match);
            }
            renderedModels = sliced;
        }
        const hiddenSearchCount = models.length - renderedModels.length;
        return (<col {...s.modelPickerGroup} key={tab.key} role="group" label={tab.label}>
        {showGroupHead ? (<row w="full" {...s.modelPickerGroupHead} title={disabledProviderSet.has(tab.key)
                ? disabledProviderReason
                : undefined} {...(((!collapsibleGroups && hideProviderLabel) || undefined) ? s.modelPickerGroupHeadLabelHidden : null)} {...((collapsibleGroups || undefined) ? s.modelPickerGroupHeadCollapsible : null)}>
          {collapsibleGroups ? (<row role="button" focusable={!trimmedQuery} focusRing={focusRing} {...s.modelPickerGroupToggle} expanded={open} disabled={Boolean(trimmedQuery)} onPress={trimmedQuery ? undefined : () => {
                toggleSection(tab.key);
                if (!open && requiresAuth && models.length === 0) {
                    toggleExpanded(tab.key);
                }
                else if (open && expanded) {
                    toggleExpanded(null);
                }
            }}>
              <row {...s.modelPickerGroupIcon}>
                <BrandIcon brand={tab.key} size={13} />
              </row>
              <text {...s.modelPickerGroupLabel}>{tab.label}</text>
              {section.onAccount ? (<text {...s.modelPickerGroupNote} title={t("settings.modelPicker.accountKeyTitle")}>
                  {t("settings.modelPicker.accountKey")}
                </text>) : section.onlyHere ? (<text {...s.modelPickerGroupNote}>
                  {t("settings.engineAccounts.whereComputer")}
                </text>) : isStella && stellaNote ? (<text {...s.modelPickerGroupNote}>{stellaNote}</text>) : null}
              {!open && sectionHoldsSelection ? (<Icon icon={withStroke(Icons.stella.Check, 2)} size={12} color={s.modelPickerGroupCheck.color} />) : null}
              <col grow={1} />
              <box shrink={false} rotate={open ? Math.PI : 0} motion={s.modelPickerGroupChevron.motion}>
                <Icon icon={withStroke(Icons.stella.ChevronDown, 1.75)} size={13} color={s.modelPickerGroupChevron.color} />
              </box>
            </row>) : hideProviderLabel ? null : (<>
              <row {...s.modelPickerGroupIcon}>
                <BrandIcon brand={tab.key} size={13} />
              </row>
              <text {...s.modelPickerGroupLabel}>{tab.label}</text>
              {section.onAccount ? (<text {...s.modelPickerGroupNote} title={t("settings.modelPicker.accountKeyTitle")}>
                  {t("settings.modelPicker.accountKey")}
                </text>) : section.onlyHere ? (<text {...s.modelPickerGroupNote}>
                  {t("settings.engineAccounts.whereComputer")}
                </text>) : isStella && stellaNote ? (<text {...s.modelPickerGroupNote}>{stellaNote}</text>) : null}
            </>)}
          {/* Overlay, not a column: the actions are absolutely positioned
              over the row's right end, so the toggle keeps the full width
              and every group's chevron stays in one column. */}
          <row {...s.modelPickerGroupActions} {...(open || !collapsibleGroups ? s.modelPickerGroupOpen_modelPickerGroupActions : null)}>{renderGroupActions(section)}</row>
        </row>) : null}

        {open && requiresAuth && expanded ? (<col {...s.modelPickerConnect}>
            <text w="full" {...s.modelPickerConnectHint}>{authDescription}</text>
            {supportsOAuth ? (<Button variant="primary" w="full" icon={withStroke(Icons.stella.LogIn, 1.75)} onPress={() => oauthProvider === tab.key
                    ? void cancelPendingOAuth(tab.key)
                    : void handleLoginOAuth(tab.key)} disabled={sectionDisabled && oauthProvider !== tab.key}>
                {oauthProvider === tab.key
                        ? t("settings.modelPicker.cancelSignIn")
                        : t("settings.modelPicker.signInWith", { provider: tab.label })}
              </Button>) : null}
            {supportsApiKey ? (<TextField id={`model-picker-key-${tab.key}`} secure icon={withStroke(Icons.stella.KeyRound, 1.75)} placeholder={llmEntry?.placeholder ?? t("settings.modelPicker.apiKeyPlaceholder")} value={draftKey} onValueChange={setDraftKey} onSubmit={() => {
                    if (draftKey.trim() && savingProvider !== tab.key)
                        void handleSaveKey(tab.key, tab.label);
                }} autoFocus={!supportsOAuth} disabled={sectionDisabled} label={t("settings.modelPicker.apiKeyAriaLabel", { provider: tab.label })} hideLabel trailing={<Button variant="primary" size="sm" busy={savingProvider === tab.key} onPress={() => void handleSaveKey(tab.key, tab.label)} disabled={!draftKey.trim() || sectionDisabled}>
                  {t("common.save")}
                </Button>} />) : null}
            {authError ? (<text w="full" {...s.modelPickerConnectError} role="alert">
                {authError}
              </text>) : null}
          </col>) : null}
        {open && section.onlyHere && destination && destination.kind !== "here" ? (<text w="full" {...sEnginePlace.enginePlaceLine} role="note">
            {t("settings.modelPlace.onlyHere", { place: destination.placeStart })}
          </text>) : null}
        {!open ? null : <>
          {isLocal && !expanded && models.length === 0 ? (<col {...s.modelPickerConnect}>
              <text w="full" {...s.modelPickerConnectHint}>
                {t("settings.modelPicker.local.none")}
              </text>
            </col>) : null}
          {isLocal && expanded ? (<col {...s.modelPickerConnect}>
              <text w="full" {...s.modelPickerConnectHint}>
                {t("settings.modelPicker.local.hint")}
              </text>
              <TextField id={`model-picker-local-url-${tab.key}`} placeholder={DEFAULT_LOCAL_BASE_URL} value={localBaseUrl} onValueChange={setLocalBaseUrl} disabled={sectionDisabled} label={t("settings.modelPicker.local.serverUrlAriaLabel")} hideLabel />
              <TextField id={`model-picker-local-model-${tab.key}`} placeholder="qwen3" value={localModelId} onValueChange={setLocalModelId} onSubmit={handleSubmitLocal} disabled={sectionDisabled} label={t("settings.modelPicker.local.modelNameAriaLabel")} hideLabel trailing={<Button variant="primary" size="sm" onPress={handleSubmitLocal} disabled={!localModelId.trim() || sectionDisabled}>
                  {t("settings.modelPicker.use")}
                </Button>} />
            </col>) : null}

          {acceptsModelId && !requiresAuth && expanded ? (<col {...s.modelPickerConnect}>
              <text w="full" {...s.modelPickerConnectHint}>
                {isOpenRouter
                    ? `${t("settings.modelPicker.openRouter.hintBefore")} vendor/model ${t("settings.modelPicker.openRouter.hintAfter")}`
                    : t("settings.modelPicker.customModel.hint", { provider: tab.label })}
              </text>
              <TextField id={`model-picker-custom-${tab.key}`} placeholder={isOpenRouter ? "anthropic/claude-opus-4.7" : (models.at(-1)?.modelId ?? "")} value={customModelId} onValueChange={setCustomModelId} onSubmit={() => handleSubmitCustomModel(tab.key)} disabled={sectionDisabled} label={t("settings.modelPicker.customModel.modelIdAriaLabel", { provider: tab.label })} hideLabel trailing={<Button variant="primary" size="sm" onPress={() => handleSubmitCustomModel(tab.key)} disabled={!customModelId.trim() || sectionDisabled}>
                  {t("settings.modelPicker.use")}
                </Button>} />
            </col>) : null}

          <col {...s.modelPickerModels}>
            {showDefaultRow ? (<row {...s.modelPickerModel} role="option" focusable={!sectionDisabled} focusRing={focusRing} selected={isDefaultSelected} onPress={sectionDisabled ? undefined : () => handlePick(DEFAULT_TARGET)} disabled={sectionDisabled} {...((isDefaultSelected || undefined) ? s.modelPickerModelSelected : null)}>
                <col {...s.modelPickerModelText}>
                  <text {...s.modelPickerModelName} {...s.modelPickerModelDefault_modelPickerModelName}>
                    {defaultLabel}
                  </text>
                </col>
                {!hideSelectionCheck && isDefaultSelected ? (<Icon icon={Icons.stella.Check} size={13} color={s.modelPickerModelCheck.color} />) : null}
              </row>) : null}
            {showDefaultRow && isDefaultSelected && selectedRowExtra ? (<row w="full" {...s.modelPickerSelectedExtra}>{selectedRowExtra}</row>) : null}
            {renderedModels.map((model) => {
                const selected = isDefaultSelected
                    ? resolveDefaultToModel && modelMatchesDefault(model, currentLabel)
                    : model.id === value;
                const rowRestricted = restrictThisStella &&
                    model.provider === STELLA_PROVIDER_KEY &&
                    !selected &&
                    model.allowedForAudience === false;
                return (<col key={model.id}>
                    <ModelRow model={model} providerKey={tab.key} requiresAuth={requiresAuth} selected={selected} rowRestricted={rowRestricted} restrictedPlanLabel={restrictedPlanLabel ?? null} restrictedReason={rowRestricted && !restrictedPlanLabel
                        ? (disabledProviderReason ?? null)
                        : null} onPick={handleModelRowPick} disabled={sectionDisabled} favorite={favoritesSet.has(model.id)} showFavorite={Boolean(favoriteScope)} onToggleFavorite={toggleFavorite} reasoningEffort={reasoningEffort} onSelectReasoning={onSelectReasoning} hideSelectionCheck={hideSelectionCheck} />
                    {selected && selectedRowExtra ? (<row w="full" {...s.modelPickerSelectedExtra}>{selectedRowExtra}</row>) : null}
                  </col>);
            })}
            {hiddenSearchCount > 0 ? (<row {...s.modelPickerModel} role="button" focusable focusRing={focusRing} onPress={() => setExpandedSearchSections((current) => new Set(current).add(tab.key))}>
                <col {...s.modelPickerModelText}>
                  <text {...s.modelPickerModelName}>{`${t("settings.nav.more")} (${hiddenSearchCount})`}</text>
                </col>
              </row>) : null}
          </col>
        </>}
      </col>);
    };
    const renderExtraSection = (extra: ProviderModelExtraSection) => {
        const open = openSections.has(extra.key);
        return (<col {...s.modelPickerGroup} key={extra.key} role="group" label={extra.label}>
        <row w="full" {...s.modelPickerGroupHead} {...s.modelPickerGroupHeadCollapsible}>
          <row role="button" focusable focusRing={focusRing} {...s.modelPickerGroupToggle} expanded={open} onPress={() => toggleSection(extra.key)}>
            <row {...s.modelPickerGroupIcon}>
              <BrandIcon brand={extra.brandKey ?? extra.key} size={13} />
            </row>
            <text {...s.modelPickerGroupLabel}>{extra.label}</text>
            {extra.badge ? (<text {...s.modelPickerGroupNote}>{extra.badge}</text>) : null}
            {!open && extra.selected ? (<Icon icon={withStroke(Icons.stella.Check, 2)} size={12} color={s.modelPickerGroupCheck.color} />) : null}
            <col grow={1} />
              <box shrink={false} rotate={open ? Math.PI : 0} motion={s.modelPickerGroupChevron.motion}>
                <Icon icon={withStroke(Icons.stella.ChevronDown, 1.75)} size={13} color={s.modelPickerGroupChevron.color} />
              </box>
          </row>
        </row>
        {open ? extra.content() : null}
      </col>);
    };
    const orderedSections = useMemo(() => {
        const entries: Array<
          | { kind: "catalog"; key: string; tab: ProviderTab; models: CatalogModel[] }
          | { kind: "extra"; key: string; extra: ProviderModelExtraSection }
        > = sections.map(({ tab, models }) => ({
            kind: "catalog",
            key: tab.key,
            tab,
            models,
        }));
        if (!trimmedQuery) {
            for (const extra of extraSections) {
                entries.push({ kind: "extra", key: extra.key, extra });
            }
        }
        if (sectionOrder?.length) {
            const rank = new Map(sectionOrder.map((key, index) => [key, index]));
            entries.sort((a, b) => (rank.get(a.key) ?? sectionOrder.length) -
                (rank.get(b.key) ?? sectionOrder.length));
        }
        return entries;
    }, [extraSections, sections, sectionOrder, trimmedQuery]);
    return (<col {...s.modelPickerShell} {...(inAgentPicker ? sAgent.agentModelPicker_modelPickerShell : { h: pickerH })} role="group" label={ariaLabel}>
      <col {...s.modelPickerPaneInner}>
        {hideSelectedTitle ? null : (<row {...s.modelPickerPaneHeader}>
            <row {...s.modelPickerPaneTitle}>
              <text {...s.modelPickerPaneKicker}>
                {selectedHeaderKicker ?? t("settings.modelPicker.selected")}
              </text>
              <text {...s.modelPickerPaneCurrent} title={currentLabel}>
                {currentLabel}
              </text>
            </row>
          </row>)}

        {!searchVisible ? null : inlineProviderActions || onRefresh ? (<row {...s.modelPickerSearchRow}>
            {renderSearch()}
            {inlineProviderActions ? (<row {...s.modelPickerSearchAction}>
                {renderGroupActions(getSectionContext(tabs[0]))}
              </row>) : null}
            {onRefresh ? (<IconButton icon={withStroke(Icons.stella.RefreshCw, 1.75)} size="sm" label={t("settings.modelPicker.refresh")} busy={listsRefreshing} disabled={disabled || listsRefreshing} onPress={handleRefresh} />) : null}
          </row>) : renderSearch()}

        {catalogError ? (<row w="full" {...s.modelPickerLoadError} role="status">
            <text {...s.modelPickerLoadErrorText}>{t("settings.modelPicker.loadFailed")}</text>
            {onRefresh ? (<Button variant="ghost" size="sm" onPress={handleRefresh} disabled={disabled || listsRefreshing}>
                {t("settings.modelPicker.retry")}
              </Button>) : null}
          </row>) : null}


        <col {...s.modelPickerGroups} role="listbox">
          {orderedSections.length === 0 ? (<text w="full" {...s.modelPickerEmpty}>
              {tabs.length === 0
                ? t("settings.modelPicker.empty.none")
                : t("settings.modelPicker.empty.noMatch")}
            </text>) : (() => {
                const firstExtraIdx = plansLead ? orderedSections.findIndex((other) => other.kind === "extra") : -1;
                return orderedSections.map((entry, index) => {
                    const section = entry.kind === "extra"
                        ? renderExtraSection(entry.extra)
                        : renderSection(entry.tab, entry.models);
                    const firstPlan = firstExtraIdx >= 0 && firstExtraIdx === index;
                    return firstPlan ? (<Fragment key={`lead:${entry.key}`}>
                        <text w="full" {...s.modelPickerPlansLead}>{plansLead}</text>
                        {section}
                      </Fragment>) : section;
                });
            })()}
        </col>
      </col>
      <ConfirmDialog id="model-picker-sign-out" open={signOutConfirm !== null} onOpenChange={(open) => { if (!open) setSignOutConfirm(null); }} title={t("settings.modelPicker.signOut.dialogTitle", { provider: signOutConfirm?.label ?? "" })} body={t("settings.modelPicker.signOut.dialogBody")} confirmLabel={t("settings.modelPicker.signOut.confirm")} onConfirm={() => signOutConfirm ? performSignOut(signOutConfirm.key) : undefined} />
    </col>);
}
type ModelRowProps = {
    model: CatalogModel;
    providerKey: string;
    requiresAuth: boolean;
    selected: boolean;
    rowRestricted: boolean;
    restrictedPlanLabel: string | null;
    restrictedReason: string | null;
    onPick: (modelId: string, providerKey: string, requiresAuth: boolean, anchor?: HTMLElement) => void;
    disabled: boolean;
    favorite: boolean;
    showFavorite: boolean;
    onToggleFavorite: (modelId: string) => void;
    reasoningEffort?: ReasoningEffort;
    onSelectReasoning?: (modelId: string, effort: ReasoningEffort) => void;
    hideSelectionCheck: boolean;
};

const ModelRow = memo(function ModelRow({ model, providerKey, requiresAuth, selected, rowRestricted, restrictedPlanLabel, restrictedReason, onPick, disabled, favorite, showFavorite, onToggleFavorite, reasoningEffort, onSelectReasoning, hideSelectionCheck, }: ModelRowProps) {
  const s = useProviderModelPicker();
    const t = useT();
    const [reasoningOpen, setReasoningOpen] = useState(false);
    const showReasoning = Boolean(onSelectReasoning);
    const hasActions = showReasoning || showFavorite;
    const isStellaModel = model.provider === STELLA_PROVIDER_KEY;
    const displayName = isStellaModel
        ? getStellaResolvedModelName(model)
        : model.name;
    const focusRing = focusRingFor(useTokens());
    const off = disabled || rowRestricted;
    const reasoningActive = Boolean(selected && reasoningEffort && reasoningEffort !== DEFAULT_REASONING_EFFORT);
    const currentEffort = reasoningEffort ?? DEFAULT_REASONING_EFFORT;
    return (<row {...s.modelPickerModelRow}>
      <row {...s.modelPickerModel} {...s.modelPickerModelRow_modelPickerModel} role="option" focusable={!off} focusRing={focusRing} selected={selected} title={rowRestricted && restrictedPlanLabel
            ? t("settings.modelPicker.restrictedPlan", { plan: restrictedPlanLabel })
            : rowRestricted
                ? (restrictedReason ?? undefined)
                : undefined} onPress={off ? undefined : () => onPick(model.id, providerKey, requiresAuth)} disabled={off} {...((selected || undefined) ? s.modelPickerModelSelected : null)} {...((rowRestricted || undefined) ? s.modelPickerModelRestricted : null)}>
        <col {...s.modelPickerModelText}>
          <text {...s.modelPickerModelName} {...(selected ? s.modelPickerModelNameSelected : null)}>{displayName}</text>
        </col>
        {!hideSelectionCheck && selected ? (<Icon icon={Icons.stella.Check} size={13} color={s.modelPickerModelCheck.color} />) : null}
      </row>
      {hasActions ? (<row {...s.modelPickerModelActions} {...((reasoningOpen || undefined) ? s.modelPickerModelActionsOpen : null)}>
          {showReasoning ? (<DropdownMenu id={`model-reasoning-${model.id}`} open={reasoningOpen} onOpenChange={setReasoningOpen} side="bottom" align="end" sideOffset={6} trigger={({ id, open, toggle }) => (<row id={id} role="button" focusable={!off} focusRing={focusRing} expanded={open} {...s.modelPickerModelReason} label={t("settings.modelPicker.reasoning.label")} title={t("settings.modelPicker.reasoning.label")} disabled={off} onPress={off ? undefined : toggle} {...(reasoningActive ? s.modelPickerModelReasonActive : null)} {...(off ? s.modelPickerModelReasonDisabled : null)}>
                  <Icon icon={withStroke(Icons.stella.Lightbulb, 1.75)} size={14} color={reasoningActive ? s.modelPickerModelReasonActive.color : s.modelPickerModelReason.color} />
                </row>)}>
                {REASONING_OPTIONS.map((option) => (<MenuRadioItem key={option.id} checked={currentEffort === option.id} onSelect={() => onSelectReasoning?.(model.id, option.id as ReasoningEffort)}>
                    {t(option.labelKey)}
                  </MenuRadioItem>))}
            </DropdownMenu>) : null}
          {showFavorite ? (<row role="button" focusable={!off} focusRing={focusRing} {...s.modelPickerModelStar} selected={favorite} label={favorite
                    ? t("settings.modelPicker.favorite.remove")
                    : t("settings.modelPicker.favorite.add")} title={favorite
                    ? t("settings.modelPicker.favorite.remove")
                    : t("settings.modelPicker.favorite.addTitle")} disabled={off} onPress={off ? undefined : () => onToggleFavorite(model.id)} {...((favorite || undefined) ? s.modelPickerModelStarFavorite : null)} {...(off ? s.modelPickerModelStarDisabled : null)}>
              <Icon icon={withStroke(Icons.stella.Star, 1.75)} size={14} color={favorite ? s.modelPickerModelStarFavorite.color : s.modelPickerModelStar.color} />
            </row>) : null}
        </row>) : null}
    </row>);
});
