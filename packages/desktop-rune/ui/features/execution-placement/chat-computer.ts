// The computer a chat on this device runs on, when the chat is another computer's over the device
// link: its model, and what it can run (its engine sign-ins, providers and their models), read from
// that computer's own store as the account's are read from the account's (`engines.get`,
// `providers.get`, `engines.listModels`, `providers.listModels`). Pickers in that chat show and set
// that computer's; everywhere else they stay this computer's own. Until the computer has said its
// model (one too old to say it never does), nothing here applies.
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { BackendClient } from "@stella/contracts/backend/client";
import type { EngineSettings } from "@stella/contracts/backend/engines";
import type { ProviderSettings } from "@stella/contracts/backend/providers";
import { CHATGPT_ENGINE_MODELS, CLAUDE_ENGINE_MODELS } from "@stella/contracts/engine-model-catalog";
import type { DeviceEngine } from "@stella/contracts/execution-context";
import type { P2pConversations } from "@stella/contracts/p2p";
import { getProviderDisplayName } from "@stella/contracts/provider-display";
import { useSyncExternalStore } from "react";
import type { CatalogModel } from "@/global/settings/lib/model-catalog";

/** Fired when the chat's model changes (pickers reload their preferences on it). */
export const MODEL_PREFERENCES_CHANGED_EVENT = "stella:local-model-preferences-changed";

const ANTIGRAVITY = "antigravity";

export type ChatComputerModels = {
  /** The computer's name, as this device paired it. */
  label: string;
  /** The engines it is signed in to. */
  signedIn: DeviceEngine[];
  /** Its providers with a key or sign-in there (Gemini is an engine here, in `antigravity`). */
  providers: string[];
  claudeCode: Array<{ id: string; displayName: string; description?: string }>;
  chatGpt: Array<{ id: string; name: string }>;
  antigravity: string[];
  /** Its providers' models, as this device's own catalog lists a computer's direct models. */
  directModels: CatalogModel[];
};

type ChatComputer = {
  conversationId: string;
  label: string;
  client: BackendClient | null;
  selection: CloudExecutionSelection | null;
  engines: EngineSettings | null;
  providers: ProviderSettings | null;
  /** It serves no `providers.*` (a computer from before they were served). */
  older: boolean;
  models: ChatComputerModels | null;
  loads: number;
  stop: () => void;
};

let computer: ChatComputer | null = null;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};
const preferencesChanged = () => window.dispatchEvent(new CustomEvent(MODEL_PREFERENCES_CHANGED_EVENT));

// This computer's own model choices changed outside this window (another window, a paired device
// through this computer's store, or the runtime): open pickers reload as for a change made here.
window.desktop?.system?.onLocalModelPreferencesChanged?.(preferencesChanged);

const p2pConversations = () =>
  (globalThis as { stella?: { host?: { p2p?: { conversations: P2pConversations } } } }).stella?.host?.p2p?.conversations;

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * An older computer serves no `providers.*`: it has none to offer this device. It lists no engine
 * sign-ins either, so the engine it runs now is the one known to be signed in there.
 */
const NO_PROVIDERS: ProviderSettings = { providers: [] };

/** An older computer can't list an engine's models: the built-in catalog's are the ones it knows. */
const BUILT_IN_ENGINE_MODELS = { anthropic: CLAUDE_ENGINE_MODELS, chatgpt: CHATGPT_ENGINE_MODELS } as const;

/** Reads the computer's model lists for what it says it can run now. */
const load = async (target: ChatComputer): Promise<void> => {
  const { client, engines, providers, selection } = target;
  if (!client || !engines || !providers) return;
  const run = ++target.loads;
  const signedIn = new Set<string>(engines.connections.filter((connection) => connection.active).map((connection) => connection.provider));
  if (target.older && (selection?.engine === "anthropic" || selection?.engine === "chatgpt")) signedIn.add(selection.engine);
  const connected = providers.providers.filter((provider) => provider.connection?.status === "ok").map((provider) => provider.id);
  const engineModels = (provider: "anthropic" | "chatgpt") =>
    signedIn.has(provider)
      ? client.call("engines.listModels", { provider }).then(
          (result) => result?.models ?? [],
          () => [...BUILT_IN_ENGINE_MODELS[provider]],
        )
      : Promise.resolve([]);
  const [claude, chatGpt, lists] = await Promise.all([
    engineModels("anthropic"),
    engineModels("chatgpt"),
    Promise.all(
      connected.map((provider) =>
        client.call("providers.listModels", { provider }).then(
          (result) => [provider, result.models] as const,
          () => [provider, []] as const,
        ),
      ),
    ),
  ]);
  if (computer !== target || target.loads !== run) return;
  const antigravity = lists.find(([provider]) => provider === ANTIGRAVITY)?.[1].map((model) => model.id) ?? [];
  const models: ChatComputerModels = {
    label: target.label,
    signedIn: [
      ...(signedIn.has("anthropic") ? (["claude-code"] as const) : []),
      ...(signedIn.has("chatgpt") ? (["chatgpt"] as const) : []),
      ...(connected.includes(ANTIGRAVITY) ? (["antigravity"] as const) : []),
    ],
    providers: connected.filter((provider) => provider !== ANTIGRAVITY),
    claudeCode: claude.map((model) => ({ id: model.id, displayName: model.name, ...(model.description ? { description: model.description } : {}) })),
    chatGpt: chatGpt.map((model) => ({ id: model.id, name: model.name })),
    antigravity,
    directModels: lists
      .filter(([provider]) => provider !== ANTIGRAVITY)
      .flatMap(([provider, list]) =>
        list.map(
          (model): CatalogModel => ({
            id: `${provider}/${model.id}`,
            modelId: model.id,
            name: model.name || model.id,
            provider,
            providerName: getProviderDisplayName(provider),
            source: "local",
            contextWindow: model.contextWindow,
            input: model.supportsImages ? ["text", "image"] : ["text"],
            reasoning: model.reasoning,
          }),
        ),
      ),
  };
  if (sameJson(models, target.models)) return;
  target.models = models;
  notify();
};

/** Follows the open chat: another computer's chat makes its model and its models that computer's. */
export function followChatComputer(conversationId: string | null, label = ""): void {
  const conversations = p2pConversations();
  const owned = conversationId && conversations?.owns(conversationId) ? conversationId : null;
  if ((computer?.conversationId ?? null) === owned) {
    if (computer && label && computer.label !== label) {
      computer.label = label;
      if (computer.models) computer.models = { ...computer.models, label };
      notify();
    }
    return;
  }
  computer?.stop();
  computer = null;
  if (owned) {
    const client = conversations?.owner(owned)?.client ?? null;
    const next: ChatComputer = { conversationId: owned, label, client, selection: null, engines: null, providers: null, older: false, models: null, loads: 0, stop: () => {} };
    computer = next;
    const stopEngines =
      client?.watch(
        "engines.get",
        {},
        (settings) => {
          const selection = settings.selection ?? settings.execution;
          const previousEngine = next.selection?.engine;
          const selectionChanged = !next.selection || !sameJson(next.selection, selection);
          const offerChanged = !next.engines || !sameJson(next.engines.connections, settings.connections);
          next.selection = selection;
          next.engines = settings;
          if (computer !== next) return;
          if (offerChanged || (next.older && selection?.engine !== previousEngine)) void load(next);
          if (selectionChanged) {
            notify();
            preferencesChanged();
          }
        },
        () => undefined,
      ) ?? (() => {});
    const stopProviders =
      client?.watch(
        "providers.get",
        {},
        (settings) => {
          if (next.providers && sameJson(next.providers, settings)) return;
          next.providers = settings;
          if (computer === next) void load(next);
        },
        () => {
          if (next.providers) return;
          next.older = true;
          next.providers = NO_PROVIDERS;
          if (computer === next) void load(next);
        },
      ) ?? (() => {});
    next.stop = () => {
      stopEngines();
      stopProviders();
    };
  }
  notify();
  preferencesChanged();
}

/** The open chat's computer, once it has said which model it runs; null in this computer's own chats. */
export const chatComputer = (): { conversationId: string; client: BackendClient | null; selection: CloudExecutionSelection; label: string } | null =>
  computer?.selection ? { conversationId: computer.conversationId, client: computer.client, selection: computer.selection, label: computer.label } : null;

/** Records a choice this device just made for the computer, before its store says it back. */
export const noteChatComputerSelection = (conversationId: string, selection: CloudExecutionSelection): void => {
  if (computer?.conversationId === conversationId) computer.selection = selection;
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Subscribes to changes in the active chat computer target or its known selection/models. */
export const subscribeChatComputer = subscribe;

/** Whether this chat is another computer's and that computer has said which model it runs. */
export function useChatComputerKnown(conversationId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => Boolean(conversationId && computer?.selection && computer.conversationId === conversationId));
}

/**
 * What the open chat's computer can run, once it has said its model and its lists have arrived;
 * null in this computer's own chats (or with a computer too old to say its model, whose pickers stay this one's).
 */
export function useChatComputerModels(): ChatComputerModels | null {
  return useSyncExternalStore(subscribe, () => (computer?.selection ? computer.models : null));
}

/** The name of the computer whose models pickers show right now (null in this computer's own chats). */
export function useChatComputerLabel(): string | null {
  return useSyncExternalStore(subscribe, () => (computer?.selection ? computer.label : null));
}
