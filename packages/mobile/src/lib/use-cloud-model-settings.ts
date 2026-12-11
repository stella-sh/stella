import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert } from "react-native";
import { DEFAULT_CODEX_MODEL, type CloudExecutionSelection } from "@stella/contracts/agent-engine";
import {
  ANTIGRAVITY_MODEL_IDS,
  antigravityModelInUse,
  antigravityModelLevels,
  antigravityModelName,
  antigravityModelOptions,
  CLAUDE_CODE_ALIAS_LABELS,
  ENGINE_MODEL_CATALOG,
  type EngineModelCatalog,
  type EngineModelOption,
} from "@stella/contracts/engine-model-catalog";
import { isEngineConnectionUsable, isUnsupportedEngineCall, type EngineSettings } from "@stella/contracts/backend/engines";
import type { BackendClient } from "@stella/contracts/backend/client";
import {
  normalizeReasoningEffortLevel,
  REASONING_EFFORT_LEVELS,
  reasoningEffortAfterModelPick,
  reasoningEffortRunsAt,
  type ReasoningEffortLevel,
} from "@stella/contracts/reasoning-effort";
import {
  isComputerOnlyProviderId,
  type AccountProvider,
  type ComputerOnlyProviderId,
  type ProviderModel,
} from "@stella/contracts/backend/providers";
import { useT } from "../i18n";
import { getBackendClient, readBackendView, useBackendView } from "./backend";
import { authClient } from "./auth-client";
import { getAuthTokenForSubject } from "./auth-token";
import { observeCloudConversationIdentity } from "./cloud-conversation-auth";
import { useTokenOwner } from "./use-token-owner";
import { runOwnerBoundModelRequest } from "./cloud-model-selection";
import {
  fetchStellaCatalog,
  STELLA_DEFAULT_MODEL,
  stellaModelLabel,
  type StellaCatalog,
} from "./stella-model-catalog";
import { notifyError } from "./haptics";
import { userFacingError } from "./user-facing-error";
import { currentServerFeatures } from "./server-features";

export type ModelEngine = Exclude<CloudExecutionSelection["engine"], "provider">;

/** A write the picker owes its store: a pick, or an automatic one that only an account without a pick takes. */
type ModelWrite = { kind: "pick" | "initial"; execution: CloudExecutionSelection };

export const MODEL_ENGINE_OPTIONS: ReadonlyArray<{ id: ModelEngine; label: string }> = [
  { id: "stella", label: "Stella" },
  { id: "anthropic", label: "Claude Code" },
  { id: "chatgpt", label: "ChatGPT" },
];

const EMPTY_CATALOG: StellaCatalog = { models: [], agentKeys: [] };
const EMPTY_ENGINE_MODELS: EngineModelCatalog = { claude: [], chatgpt: [] };

export type ModelOption = {
  id: string;
  label: string;
  description?: string;
  selected: boolean;
  available: boolean;
};

export type Brain =
  | {
      id: ModelEngine;
      kind: "engine";
      engine: ModelEngine;
      label: string;
      mark: string;
    }
  | {
      id: string;
      kind: "provider";
      provider: AccountProvider;
      label: string;
      mark: string;
    }
  | {
      id: string;
      kind: "computer";
      provider: ComputerOnlyProviderId;
      label: string;
      mark: string;
    };

export const providerBrainId = (provider: string) => `provider:${provider}`;

export const brainIdOf = (execution: CloudExecutionSelection): string =>
  execution.engine === "provider"
    ? providerBrainId(execution.provider)
    : execution.engine;

const ENGINE_MARKS: Record<ModelEngine, string> = {
  stella: "stella",
  anthropic: "anthropic",
  chatgpt: "chatgpt",
};

const ENGINE_OWNED_PROVIDERS = new Set(["stella", "chatgpt"]);

const COMPUTER_BRAINS: ReadonlyArray<{
  provider: ComputerOnlyProviderId;
  label: string;
}> = [{ provider: "antigravity", label: "Gemini" }];

const computerDefaultModel = (reported: readonly string[]): string =>
  antigravityModelOptions(reported)[0]?.id ?? ANTIGRAVITY_MODEL_IDS[0]!;

type ProviderModelsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; models: ProviderModel[] };

type LoadedState = {
  scope: string;
  execution: CloudExecutionSelection;
  catalog: StellaCatalog;
  engineModels: EngineModelCatalog;
  connectedProviders: string[];
  providers: AccountProvider[];
  /** A computer's own Gemini models (its sign-in), or null when the account's devices say them. */
  computerAntigravity: string[] | null;
  /** A computer from before computers served their providers and engine sign-ins. */
  olderComputer: boolean;
};

const engineModelList = (
  engineModels: EngineModelCatalog,
  engine: ModelEngine,
): EngineModelOption[] =>
  engine === "anthropic"
    ? engineModels.claude
    : engine === "chatgpt"
      ? engineModels.chatgpt
      : [];

const defaultModelFor = (
  engine: ModelEngine,
  engineModels: EngineModelCatalog,
): string =>
  engine === "stella"
    ? STELLA_DEFAULT_MODEL
    : (engineModelList(engineModels, engine)[0]?.id ??
      (engine === "anthropic" ? "default" : DEFAULT_CODEX_MODEL));

/** A paired computer whose own chat model this picker shows and sets, through its store over the device link. */
/** A paired computer whose own model a chat sets; `name` is what the phone calls it. */
export type ModelComputer = { key: string; client: BackendClient; name: string };

/** The computer's `engines.get`, live; null until it arrives. */
const useComputerEngines = (computer: ModelComputer | null, active: boolean): EngineSettings | null => {
  const [value, setValue] = useState<{ key: string; settings: EngineSettings } | null>(null);
  const client = computer?.client;
  const key = computer?.key;
  useEffect(() => {
    if (!client || !key || !active) return;
    return client.watch("engines.get", {}, (settings) => setValue({ key, settings }), () => undefined);
  }, [client, key, active]);
  return value && value.key === key ? value.settings : null;
};

export function useCloudModelSettings(active: boolean, computer: ModelComputer | null = null) {
  const t = useT();
  const session = authClient.useSession();
  const identity = useMemo(
    () => observeCloudConversationIdentity(session.data),
    [session.data?.user?.id, session.data?.session?.id],
  );
  const owner = useTokenOwner(identity).identity;
  const scope = computer
    ? `computer:${computer.key}`
    : owner
      ? `${owner.identityKey}:${owner.identityRevision}`
      : null;
  const currentScope = useRef<string | null>(scope);
  const writePending = useRef(false);
  const desired = useRef<ModelWrite | null>(null);
  const readRevision = useRef(0);
  const [state, setState] = useState<LoadedState | null>(null);
  const [loading, setLoading] = useState(false);
  const [providerModels, setProviderModels] = useState<
    Record<string, ProviderModelsState>
  >({});
  const providerModelsRef = useRef(providerModels);
  providerModelsRef.current = providerModels;
  useLayoutEffect(() => {
    currentScope.current = scope;
    writePending.current = false;
    desired.current = null;
    setLoading(false);
    setProviderModels({});
    return () => { currentScope.current = null; };
  }, [scope]);
  const loaded = state?.scope === scope ? state : null;
  const execution = loaded?.execution ?? null;
  const catalog = loaded?.catalog ?? EMPTY_CATALOG;
  const engineModels = loaded?.engineModels ?? EMPTY_ENGINE_MODELS;
  const connectedProviders = loaded?.connectedProviders;
  const providers = loaded?.providers;
  const computerAntigravity = loaded?.computerAntigravity ?? null;

  /** The chat whose model list already failed to load once: a flapping link doesn't stack alerts. */
  const alertedScope = useRef<string | null>(null);
  const refresh = useCallback(async () => {
    if (!scope || !active || writePending.current || (!computer && !owner)) return;
    const revision = ++readRevision.current;
    setLoading(true);
    try {
      const next = computer
        ? await readComputerModels(computer.client)
        : await runOwnerBoundModelRequest({
        getToken: () => getAuthTokenForSubject(owner!.expectedSubject),
        isCurrent: () => currentScope.current === scope && readRevision.current === revision,
        request: async (token) => {
          const [settings, catalog, chatgptModels, providerSettings] = await Promise.all([
            readBackendView("engines.get", {}),
            fetchStellaCatalog({ headers: { Authorization: `Bearer ${token}` } }),
            getBackendClient()
              .call("engines.listModels", { provider: "chatgpt" })
              .catch(() => null),
            readBackendView("providers.get", {}).catch(() => null),
          ]);
          return {
            execution: settings.selection ?? settings.execution,
            providers: (providerSettings?.providers ?? []).filter(
              (provider) => !ENGINE_OWNED_PROVIDERS.has(provider.id),
            ),
            connectedProviders: settings.connections
              .filter(isEngineConnectionUsable)
              .map((row) => row.provider),
            engineModels: chatgptModels?.models.length
              ? { ...ENGINE_MODEL_CATALOG, chatgpt: chatgptModels.models }
              : ENGINE_MODEL_CATALOG,
            catalog,
            computerAntigravity: null,
            olderComputer: false,
          };
        },
      });
      if (next && currentScope.current === scope && readRevision.current === revision) setState({ scope, ...next });
    } catch (error) {
      if (currentScope.current === scope && readRevision.current === revision && alertedScope.current !== scope) {
        alertedScope.current = scope;
        Alert.alert(t("settings.compactModelList.loadFailed"), userFacingError(error));
      }
    } finally {
      if (currentScope.current === scope && readRevision.current === revision) setLoading(false);
    }
  }, [computer, owner, scope, active, t]);
  useEffect(() => { void refresh(); }, [refresh]);
  const { value: accountEngines } = useBackendView(
    "engines.get",
    active && scope && !computer ? {} : "skip",
  );
  const computerEngines = useComputerEngines(computer, active);
  const liveEngines = computer ? computerEngines : accountEngines;
  const { value: devices } = useBackendView(
    "devices.list",
    active && scope && !computer ? {} : "skip",
  );
  const computerName = computer?.name;
  const computerSignIns = useMemo(() => {
    const signedIn: Record<string, string[]> = {};
    // A computer's chat runs only there: its own Gemini sign-in is the one that counts.
    if (computerName !== undefined) {
      if (computerAntigravity !== null) {
        for (const { provider } of COMPUTER_BRAINS) signedIn[provider] = [computerName];
      }
      return signedIn;
    }
    for (const device of devices?.devices ?? []) {
      if (!device.online) continue;
      for (const { provider } of COMPUTER_BRAINS) {
        if (!device.availability?.capabilities.includes(provider)) continue;
        (signedIn[provider] ??= []).push(device.label?.trim() || "your computer");
      }
    }
    return signedIn;
  }, [computerAntigravity, computerName, devices]);
  const antigravityModels = useMemo(
    () =>
      computerAntigravity ??
      (devices?.devices ?? []).flatMap((device) =>
        device.online && device.availability?.capabilities.includes("antigravity")
          ? (device.availability.antigravityModels ?? [])
          : [],
      ),
    [computerAntigravity, devices],
  );
  useEffect(() => {
    if (!liveEngines || writePending.current) return;
    const liveExecution = liveEngines.selection ?? liveEngines.execution;
    setState((current) => {
      if (current?.scope !== scope) return current;
      const liveConnected = computer
        ? computerEngineSignIns(liveEngines, current.olderComputer)
        : connectedEngines(liveEngines, false);
      return JSON.stringify(current.execution) === JSON.stringify(liveExecution) &&
        JSON.stringify(current.connectedProviders) === JSON.stringify(liveConnected)
        ? current
        : { ...current, execution: liveExecution, connectedProviders: liveConnected };
    });
  }, [computer, liveEngines, scope]);

  const write = useCallback((next: ModelWrite) => {
    if (!active || !scope || !loaded || (!computer && !owner)) return;
    ++readRevision.current;
    setLoading(false);
    setState((current) =>
      current?.scope === scope
        ? {
            ...current,
            execution: next.execution,
          }
        : current,
    );
    // A pick replaces whatever is still queued; an automatic one never replaces a pick.
    desired.current = next.kind === "initial" && desired.current ? desired.current : next;
    if (writePending.current) return;
    writePending.current = true;
    let saved = loaded.execution;
    const send = async <T,>(request: (client: BackendClient) => Promise<T>): Promise<T | undefined> =>
      computer
        ? await request(computer.client)
        : await runOwnerBoundModelRequest({
            getToken: () => getAuthTokenForSubject(owner!.expectedSubject),
            isCurrent: () => currentScope.current === scope,
            request: async () => await request(getBackendClient()),
          });
    const show = (held: CloudExecutionSelection) => {
      if (desired.current || currentScope.current !== scope) return;
      setState((current) => (current?.scope === scope ? { ...current, execution: held } : current));
    };
    void (async () => {
      try {
        while (desired.current && currentScope.current === scope) {
          const target = desired.current;
          desired.current = null;
          if (target.kind === "pick") {
            await send((client) => client.call("engines.setExecution", { execution: target.execution }));
            saved = target.execution;
            continue;
          }
          try {
            const result = await send((client) => client.call("engines.setExecutionIfUnpicked", { execution: target.execution }));
            if (!result) break;
            saved = result.applied ? target.execution : (result.selection ?? saved);
          } catch (error) {
            if (!isUnsupportedEngineCall(error)) throw error;
            await send((client) => client.call("engines.setExecution", { execution: target.execution }));
            saved = target.execution;
          }
          show(saved);
        }
      } catch (error) {
        if (currentScope.current === scope) {
          desired.current = null;
          setState((current) => (current?.scope === scope ? { ...current, execution: saved } : current));
          notifyError();
          Alert.alert(t("app.chat.miniModelPicker.updateFailedTitle"), userFacingError(error));
        }
      } finally {
        if (currentScope.current === scope) writePending.current = false;
      }
    })();
  }, [active, computer, owner, scope, loaded, t]);

  const apply = useCallback((next: CloudExecutionSelection) => write({ kind: "pick", execution: next }), [write]);

  const brainId = execution ? brainIdOf(execution) : "stella";
  const engine: CloudExecutionSelection["engine"] = execution?.engine ?? "stella";
  const effort = normalizeReasoningEffortLevel(execution?.reasoningEffort);

  const loadProviderModels = useCallback(
    async (provider: string, force = false): Promise<ProviderModel[] | null> => {
      const known = providerModelsRef.current[provider];
      if (!force && known?.status === "ready") return known.models;
      if (!force && known?.status === "loading") return null;
      if (!scope) return null;
      const requestScope = scope;
      setProviderModels((current) => ({ ...current, [provider]: { status: "loading" } }));
      try {
        const result = await (computer?.client ?? getBackendClient()).call("providers.listModels", { provider });
        if (currentScope.current !== requestScope) return null;
        setProviderModels((current) => ({
          ...current,
          [provider]: { status: "ready", models: result.models },
        }));
        return result.models;
      } catch {
        if (currentScope.current !== requestScope) return null;
        setProviderModels((current) => ({ ...current, [provider]: { status: "error" } }));
        return null;
      }
    },
    [computer, scope],
  );

  useEffect(() => {
    if (execution?.engine === "provider" && !isComputerOnlyProviderId(execution.provider)) {
      void loadProviderModels(execution.provider);
    }
  }, [execution, loadProviderModels]);

  const selectProviderModel = useCallback(
    (provider: string, model: string) => {
      if (!execution) return;
      const reasoningEffort =
        execution.engine === "provider" && execution.provider === provider
          ? execution.reasoningEffort
          : reasoningEffortAfterModelPick(
              effort,
              execution.engine === "stella" ? execution.model : undefined,
              undefined,
            );
      void apply({ engine: "provider", provider, model, reasoningEffort });
    },
    [apply, effort, execution],
  );

  const engineExecution = useCallback(
    (targetEngine: ModelEngine, model: string): CloudExecutionSelection | null => {
      const reasoningEffort = reasoningEffortAfterModelPick(
        effort,
        execution?.engine === "stella" ? execution.model : undefined,
        targetEngine === "stella" ? model : undefined,
      );
      if (targetEngine === "stella") {
        const allowed =
          model === STELLA_DEFAULT_MODEL ||
          catalog.models.some((entry) => entry.id === model && entry.allowedForAudience);
        return allowed ? { engine: "stella", provider: "stella", model, reasoningEffort } : null;
      }
      if (!engineModelList(engineModels, targetEngine).some((entry) => entry.id === model)) return null;
      return targetEngine === "anthropic"
        ? { engine: "anthropic", provider: "anthropic", model, reasoningEffort }
        : { engine: "chatgpt", provider: "chatgpt", model, reasoningEffort };
    },
    [catalog.models, effort, engineModels, execution],
  );

  const selectEngineModel = useCallback(
    (targetEngine: ModelEngine, model: string) => {
      if (!execution) return;
      const next = engineExecution(targetEngine, model);
      if (next) void apply(next);
    },
    [apply, engineExecution, execution],
  );

  const selectEngine = useCallback(
    (targetEngine: ModelEngine) => {
      if (!execution || targetEngine === execution.engine) return;
      selectEngineModel(targetEngine, defaultModelFor(targetEngine, engineModels));
    },
    [engineModels, execution, selectEngineModel],
  );

  useEffect(() => {
    // A computer's own model is that computer's choice: only the account's picker moves off Stella here.
    if (computer || !loaded || loaded.execution.engine !== "stella") return;
    if (currentServerFeatures().managedModels) return;
    // Only an account with no pick of its own gets one this way: a pick the user made stays theirs.
    if (!accountEngines || accountEngines.selectedAt !== null) return;
    const target: ModelEngine | null = loaded.connectedProviders.includes("anthropic")
      ? "anthropic"
      : loaded.connectedProviders.includes("chatgpt")
        ? "chatgpt"
        : null;
    const next = target ? engineExecution(target, defaultModelFor(target, loaded.engineModels)) : null;
    if (next) write({ kind: "initial", execution: next });
  }, [accountEngines, computer, engineExecution, loaded, write]);

  const selectEffort = useCallback(
    (next: CloudExecutionSelection["reasoningEffort"]) => {
      // The effort goes onto the pick as the account has it now, so a model picked elsewhere since this screen
      // last read it isn't put back.
      const live = liveEngines && !writePending.current ? (liveEngines.selection ?? liveEngines.execution) : null;
      const base = live ?? execution;
      if (base) write({ kind: "pick", execution: { ...base, reasoningEffort: next } });
    },
    [execution, liveEngines, write],
  );

  const onComputer = Boolean(computer);
  const brains = useMemo((): Brain[] => {
    // A computer offers the engines it is signed in to and its Gemini sign-in; it runs no Stella models signed out.
    const managed = !onComputer && currentServerFeatures().managedModels;
    const builtIn: Brain[] = MODEL_ENGINE_OPTIONS.filter((option) =>
      onComputer
        ? option.id !== "stella" && (connectedProviders ?? []).includes(option.id)
        : managed || option.id !== "stella",
    ).map((option) => ({
      id: option.id,
      kind: "engine",
      engine: option.id,
      label: option.label,
      mark: ENGINE_MARKS[option.id],
    }));
    const computer: Brain[] = COMPUTER_BRAINS.filter(
      (brain) => !onComputer || computerAntigravity !== null,
    ).map((brain) => ({
      id: providerBrainId(brain.provider),
      kind: "computer",
      provider: brain.provider,
      label: brain.label,
      mark: brain.provider,
    }));
    const accounts: Brain[] = (providers ?? []).map((provider) => ({
      id: providerBrainId(provider.id),
      kind: "provider",
      provider,
      label: provider.label,
      mark: provider.id,
    }));
    return [...builtIn, ...computer, ...accounts];
  }, [computerAntigravity, connectedProviders, onComputer, providers]);

  const providerModelState = useCallback(
    (provider: string): ProviderModelsState | undefined => providerModels[provider],
    [providerModels],
  );

  const modelsFor = useCallback(
    (target: string): ModelOption[] => {
      if (target.startsWith("provider:") && isComputerOnlyProviderId(target.slice("provider:".length))) {
        const provider = target.slice("provider:".length);
        const selectedId =
          execution?.engine === "provider" && execution.provider === provider
            ? antigravityModelInUse(execution.model, antigravityModels)
            : null;
        return antigravityModelOptions(antigravityModels).map((model) => ({
          id: model.id,
          label: model.name,
          description: model.description,
          selected: model.id === selectedId,
          available: true,
        }));
      }
      if (target.startsWith("provider:")) {
        const provider = target.slice("provider:".length);
        const state = providerModels[provider];
        const selectedId =
          execution?.engine === "provider" && execution.provider === provider
            ? execution.model
            : null;
        const models = state?.status === "ready" ? state.models : [];
        const options = models.map((model) => ({
          id: model.id,
          label: model.name,
          selected: model.id === selectedId,
          available: true,
        }));
        if (selectedId && !options.some((option) => option.selected)) {
          options.unshift({ id: selectedId, label: selectedId, selected: true, available: true });
        }
        return options;
      }
      const targetEngine = target as ModelEngine;
      const selectedId = execution?.engine === targetEngine ? execution.model : null;
      if (targetEngine === "stella") {
        const models = catalog.models.some((model) => model.id === STELLA_DEFAULT_MODEL)
          ? catalog.models
          : [
              { id: STELLA_DEFAULT_MODEL, name: "Stella Recommended", allowedForAudience: true },
              ...catalog.models,
            ];
        return models.map((model) => ({
          id: model.id,
          label: model.name,
          selected: model.id === selectedId,
          available: model.allowedForAudience,
        }));
      }
      return engineModelList(engineModels, targetEngine).map((model) => ({
        id: model.id,
        label: model.name,
        description: model.description,
        selected: model.id === selectedId,
        available: true,
      }));
    },
    [antigravityModels, catalog.models, engineModels, execution, providerModels],
  );

  const label = useMemo(() => {
    if (!execution) return "Stella";
    if (execution.engine === "provider" && isComputerOnlyProviderId(execution.provider)) {
      return antigravityModelName(antigravityModelInUse(execution.model, antigravityModels));
    }
    if (execution.engine === "provider") {
      const state = providerModels[execution.provider];
      const name =
        (state?.status === "ready"
          ? state.models.find((model) => model.id === execution.model)?.name
          : undefined) ?? execution.model;
      return name;
    }
    if (execution.engine === "stella") return stellaModelLabel(catalog, execution.model);
    if (execution.engine === "anthropic") {
      const name =
        CLAUDE_CODE_ALIAS_LABELS[execution.model] ??
        engineModelList(engineModels, execution.engine).find((model) => model.id === execution.model)
          ?.name ??
        execution.model;
      return `Claude Code · ${name}`;
    }
    return (
      engineModelList(engineModels, execution.engine).find((model) => model.id === execution.model)
        ?.name ?? execution.model
    );
  }, [antigravityModels, catalog, engineModels, execution, providerModels]);

  const models = useMemo(
    () => modelsFor(brainId).filter((model) => model.available),
    [brainId, modelsFor],
  );

  const currentProviderModel =
    execution?.engine === "provider"
      ? (() => {
          const state = providerModels[execution.provider];
          return state?.status === "ready"
            ? state.models.find((model) => model.id === execution.model)
            : undefined;
        })()
      : undefined;
  const isStellaDefault =
    execution?.engine === "stella" &&
    (!execution.model || execution.model === "stella/default");
  // The levels the chosen model really runs at (others go to the nearest); undefined when unknown.
  const effortLevels = useMemo((): readonly ReasoningEffortLevel[] | undefined => {
    if (!execution) return undefined;
    // Claude Code sends each of the five levels to every Claude model as it is.
    if (execution.engine === "anthropic") return REASONING_EFFORT_LEVELS;
    if (execution.engine === "provider" && isComputerOnlyProviderId(execution.provider)) {
      return antigravityModelLevels(antigravityModels, execution.model);
    }
    if (execution.engine === "stella") return catalog.models.find((model) => model.id === execution.model)?.reasoningLevels;
    return undefined;
  }, [antigravityModels, catalog.models, execution]);
  const effortShown = reasoningEffortRunsAt(effort, effortLevels);
  const supportsEffortSelection = Boolean(
    execution &&
      !isStellaDefault &&
      effortLevels?.length !== 0 &&
      (execution.engine !== "provider" || currentProviderModel?.reasoning !== false),
  );

  return useMemo(
    () => ({
      execution,
      engine,
      brainId,
      brains,
      providers,
      providerModelState,
      loadProviderModels,
      selectProviderModel,
      loading,
      refresh,
      label,
      effort: effortShown,
      effortLevels,
      supportsEffortSelection,
      connectedProviders,
      computerSignIns,
      /** Set in a computer's chat: its sign-ins and keys are managed on that computer, not here. */
      onComputer,
      computerDefaultModel: computerDefaultModel(antigravityModels),
      models,
      modelsFor,
      selectModel: (model: string) =>
        execution?.engine === "provider"
          ? selectProviderModel(execution.provider, model)
          : selectEngineModel(engine as ModelEngine, model),
      selectEngineModel,
      selectEngine,
      selectEffort,
    }),
    [
      brainId,
      brains,
      providers,
      providerModelState,
      loadProviderModels,
      selectProviderModel,
      supportsEffortSelection,
      connectedProviders,
      computerSignIns,
      onComputer,
      antigravityModels,
      effortShown,
      effortLevels,
      engine,
      execution,
      label,
      loading,
      models,
      modelsFor,
      refresh,
      selectEffort,
      selectEngine,
      selectEngineModel,
    ],
  );
}

export type ModelSettings = ReturnType<typeof useCloudModelSettings>;

/**
 * The engines signed in where the model runs. The account's Claude Code counts once it can run in
 * the cloud; a computer's engines are its own sign-ins, active on it.
 */
const connectedEngines = (settings: EngineSettings, computer: boolean): string[] =>
  settings.connections
    .filter((row) => (computer ? row.active : isEngineConnectionUsable(row)))
    .map((row) => row.provider);

/**
 * The engines a computer is signed in to. An older computer lists none: the engine it runs now is
 * the one known to be signed in there.
 */
const computerEngineSignIns = (settings: EngineSettings, older: boolean): string[] => {
  const connected = connectedEngines(settings, true);
  const engine = (settings.selection ?? settings.execution).engine;
  if (older && (engine === "anthropic" || engine === "chatgpt") && !connected.includes(engine)) connected.push(engine);
  return connected;
};

/**
 * A computer's chat model and what it can run, from its own store: the engines it is signed in to
 * and their models, its providers, and its Gemini models. It holds no Stella catalog.
 */
const readComputerModels = async (client: BackendClient): Promise<Omit<LoadedState, "scope">> => {
  const [settings, providerSettings] = await Promise.all([
    client.read("engines.get", {}, { timeoutMs: 15_000 }),
    client.read("providers.get", {}, { timeoutMs: 15_000 }).catch(() => null),
  ]);
  // Serving no providers marks a computer from before it served them (or its engine sign-ins).
  const olderComputer = !providerSettings;
  const connected = computerEngineSignIns(settings, olderComputer);
  const signedInProviders = (providerSettings?.providers ?? []).filter(
    (provider) => provider.connection?.status === "ok",
  );
  const engineModels = (provider: "anthropic" | "chatgpt") =>
    connected.includes(provider)
      ? client.call("engines.listModels", { provider }).then(
          (result) => result?.models ?? [],
          // An older computer can't list its engines' models: the built-in catalog's are the ones it knows.
          () => [...(provider === "anthropic" ? ENGINE_MODEL_CATALOG.claude : ENGINE_MODEL_CATALOG.chatgpt)],
        )
      : Promise.resolve([]);
  const [claude, chatgpt, antigravity] = await Promise.all([
    engineModels("anthropic"),
    engineModels("chatgpt"),
    signedInProviders.some((provider) => isComputerOnlyProviderId(provider.id))
      ? client
          .call("providers.listModels", { provider: "antigravity" })
          .then((result) => result.models.map((model) => model.id), () => [])
      : Promise.resolve(null),
  ]);
  return {
    execution: settings.selection ?? settings.execution,
    providers: signedInProviders.filter(
      (provider) => !ENGINE_OWNED_PROVIDERS.has(provider.id) && !isComputerOnlyProviderId(provider.id),
    ),
    connectedProviders: connected,
    engineModels: { claude, chatgpt },
    catalog: EMPTY_CATALOG,
    computerAntigravity: antigravity,
    olderComputer,
  };
};
