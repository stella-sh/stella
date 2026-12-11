// The model preferences Stella's pickers read and write. In another computer's chat, the chat's
// model is that computer's: it comes from its store (`engines.get`) and a pick goes back there
// (`engines.setExecution`), while everything else a picker holds (images, voice) stays this
// computer's own. Until that computer has said its model (an older one never does), pickers stay
// this computer's own. Pickers reload on `stella:local-model-preferences-changed`, which this
// fires when the chat or the computer's model changes.
import { useSyncExternalStore } from "react";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { BackendClient } from "@stella/contracts/backend/client";
import type { LocalModelPreferences } from "@stella/contracts/desktop/desktop-types";
import { cloudExecutionFromLocal, localPatchForCloudExecution, sameCloudExecution } from "@/features/cloud/cloud-model-selection-mirror";
import { chatComputer, followChatComputer, noteChatComputerSelection, subscribeChatComputer, useChatComputerKnown } from "@/features/execution-placement/chat-computer";
import { readBackendAccountEpoch, subscribeBackendAccount } from "@/platform/backend/backend-client";

/** What a pick sends to the computer, as its chat model; the rest of a patch stays here. */
const CHAT_MODEL_KEYS = new Set<keyof LocalModelPreferences>([
  "agentRuntimeEngine",
  "modelOverrides",
  "stellaConversationModelOverrides",
  "assistantPropagatedAgents",
  "reasoningEfforts",
  "stellaConversationReasoningEfforts",
  "codexModel",
  "codexModelExplicit",
  "codexReasoningEffort",
  "claudeCodeModel",
  "claudeCodeReasoningEffort",
]);

/** Every provider a computer routes to is its own. */
const EVERY_PROVIDER: ReadonlySet<string> = { has: () => true } as unknown as ReadonlySet<string>;

const system = () => window.desktop?.system;

export type ModelScope = {
  epoch: number;
  scopeGeneration: number;
  targetKey: string;
  client: BackendClient | null;
};

// Account- and computer-scoped cache + persistent mutation lock across popover/panel mounts.
let scopeGeneration = 0;
let lastObservedTargetKey = "__local__";
let lastObservedClient: BackendClient | null = null;
let cachedPrefs: { scope: ModelScope; value: LocalModelPreferences } | null = null;
let activeMutationTarget: string | null = null;
let activeMutationToken = 0;
const mutationListeners = new Set<() => void>();
const notifyMutation = () => {
  for (const listener of [...mutationListeners]) listener();
};

const currentTargetKey = (): string => chatComputer()?.conversationId ?? "__local__";
const currentTargetClient = (): BackendClient | null => chatComputer()?.client ?? null;

const invalidateScope = (): void => {
  scopeGeneration += 1;
  cachedPrefs = null;
  if (activeMutationTarget !== null) {
    activeMutationTarget = null;
    activeMutationToken += 1;
    notifyMutation();
  } else {
    activeMutationToken += 1;
  }
};

const syncObservedTarget = (): void => {
  const nextKey = currentTargetKey();
  const nextClient = currentTargetClient();
  if (nextKey !== lastObservedTargetKey || nextClient !== lastObservedClient) {
    lastObservedTargetKey = nextKey;
    lastObservedClient = nextClient;
    invalidateScope();
  }
};

subscribeBackendAccount(() => {
  lastObservedTargetKey = currentTargetKey();
  lastObservedClient = currentTargetClient();
  invalidateScope();
});

subscribeChatComputer(() => {
  syncObservedTarget();
});

export const captureModelScope = (): ModelScope => {
  syncObservedTarget();
  return {
    epoch: readBackendAccountEpoch(),
    scopeGeneration,
    targetKey: currentTargetKey(),
    client: currentTargetClient(),
  };
};

export const isModelScopeCurrent = (scope: ModelScope): boolean => {
  syncObservedTarget();
  return (
    scope.epoch === readBackendAccountEpoch() &&
    scope.scopeGeneration === scopeGeneration &&
    scope.targetKey === currentTargetKey() &&
    scope.client === currentTargetClient()
  );
};

export const isModelTargetKeyCurrent = (targetKey: string): boolean => {
  syncObservedTarget();
  return targetKey === currentTargetKey();
};

export const readCachedModelPreferences = (): LocalModelPreferences | null => {
  if (!cachedPrefs) return null;
  if (!isModelScopeCurrent(cachedPrefs.scope)) {
    cachedPrefs = null;
    return null;
  }
  return cachedPrefs.value;
};

export const writeCachedModelPreferences = (
  next: LocalModelPreferences | null,
  scope?: ModelScope,
): void => {
  if (scope && !isModelScopeCurrent(scope)) return;
  if (!next) {
    cachedPrefs = null;
    return;
  }
  cachedPrefs = {
    scope: scope ?? captureModelScope(),
    value: next,
  };
};

export const beginModelMutation = (target: string): number | null => {
  syncObservedTarget();
  if (activeMutationTarget !== null) return null;
  activeMutationTarget = target;
  activeMutationToken += 1;
  notifyMutation();
  return activeMutationToken;
};

export const isModelMutationCurrent = (token: number, scope: ModelScope): boolean =>
  activeMutationToken === token && isModelScopeCurrent(scope);

export const endModelMutation = (token: number): void => {
  if (activeMutationToken !== token) return;
  if (activeMutationTarget === null) return;
  activeMutationTarget = null;
  notifyMutation();
};

const subscribeModelMutation = (listener: () => void) => {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
};

export const useModelMutationPending = (): string | null =>
  useSyncExternalStore(
    subscribeModelMutation,
    () => activeMutationTarget,
    () => null,
  );

const withComputerModel = (device: LocalModelPreferences, selection: CloudExecutionSelection): LocalModelPreferences => ({
  ...device,
  ...localPatchForCloudExecution(device, selection),
});

/** Follows the open chat: another computer's chat makes the chat model that computer's. */
export const followModelChat = (conversationId: string | null, label?: string): void => {
  followChatComputer(conversationId, label);
  syncObservedTarget();
};

export const modelPreferences = {
  /** Whether picks go to another computer (the open chat is one of its chats, and it said its model). */
  remote: (): boolean => chatComputer() !== null,

  /** The preferences to show. */
  async get(expectedScope?: ModelScope): Promise<LocalModelPreferences | null> {
    const intent = expectedScope ?? captureModelScope();
    if (!isModelScopeCurrent(intent)) return null;
    const target = chatComputer();
    const device = (await system()?.getLocalModelPreferences?.()) ?? null;
    if (!isModelScopeCurrent(intent)) return null;
    const resolved = device && target ? withComputerModel(device, target.selection) : device;
    if (resolved) {
      writeCachedModelPreferences(resolved, intent);
    }
    return resolved;
  },

  async set(
    patch: Partial<LocalModelPreferences>,
    expectedScope?: ModelScope,
  ): Promise<LocalModelPreferences | null> {
    const intent = expectedScope ?? captureModelScope();
    if (!isModelScopeCurrent(intent)) return null;
    const target = chatComputer();
    if (!target) {
      const saved = (await system()?.setLocalModelPreferences?.(patch)) ?? null;
      if (!isModelScopeCurrent(intent)) return null;
      if (saved) writeCachedModelPreferences(saved, intent);
      return saved;
    }
    const device = await system()?.getLocalModelPreferences?.();
    if (!isModelScopeCurrent(intent)) return null;
    if (!device) throw new Error("This computer's model settings didn't load.");
    // This computer's own keys (images, voice) are saved first, whatever the chat model does.
    const own = Object.fromEntries(Object.entries(patch).filter(([key]) => !CHAT_MODEL_KEYS.has(key as keyof LocalModelPreferences)));
    const saved = Object.keys(own).length > 0 ? ((await system()?.setLocalModelPreferences?.(own)) ?? device) : device;
    if (!isModelScopeCurrent(intent)) return null;
    // Only a pick of the chat's model or effort goes to the other computer.
    if (Object.keys(patch).length === Object.keys(own).length) {
      const merged = withComputerModel(saved, target.selection);
      writeCachedModelPreferences(merged, intent);
      return merged;
    }
    const execution = cloudExecutionFromLocal({ ...withComputerModel(saved, target.selection), ...patch }, EVERY_PROVIDER);
    if (!execution) throw new Error("That model can't run on the other computer.");
    if (!sameCloudExecution(execution, target.selection)) {
      if (!target.client) throw new Error("The other computer isn't reachable.");
      if (!isModelScopeCurrent(intent)) return null;
      await target.client.call("engines.setExecution", { execution });
      if (!isModelScopeCurrent(intent)) return null;
      noteChatComputerSelection(target.conversationId, execution);
      const merged = withComputerModel(saved, execution);
      writeCachedModelPreferences(merged, intent);
      return merged;
    }
    const merged = withComputerModel(saved, execution);
    writeCachedModelPreferences(merged, intent);
    return merged;
  },
};

/** Whether this chat is another computer's and that computer has said which model it runs. */
export const useComputerModelKnown = (conversationId: string | null | undefined): boolean => useChatComputerKnown(conversationId);
