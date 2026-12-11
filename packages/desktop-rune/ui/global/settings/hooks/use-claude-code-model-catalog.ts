import {
  createResourceStore,
  useResourceStore,
} from "@/shared/lib/resource-cache";
import { useChatComputerLabel, useChatComputerModels } from "@/features/execution-placement/chat-computer";

export type ClaudeCodeCatalogModel = {
  id: string;
  displayName: string;
  description?: string;
  source: "alias" | "anthropic";
};

const ENGINE_MODEL_CATALOG_STALE_MS = 60 * 60 * 1000;
const CLAUDE_CODE_CATALOG_KEY = "default" as const;

const claudeCodeCatalogStore = createResourceStore<
  typeof CLAUDE_CODE_CATALOG_KEY,
  ClaudeCodeCatalogModel[]
>({
  staleMs: ENGINE_MODEL_CATALOG_STALE_MS,
  fetcher: async () => {
    const result = await window.desktop?.system?.listClaudeCodeModels?.();
    if (!result) throw new Error("Claude Code model discovery is unavailable.");
    return result.models;
  },
});

/** Claude Code's models: this computer's, or in another computer's chat, that computer's. */
export function useClaudeCodeModelCatalog(enabled = true) {
  const onComputer = useChatComputerLabel() !== null;
  const computer = useChatComputerModels();
  const { data, error, isLoading, isFetching, refresh } = useResourceStore(
    claudeCodeCatalogStore,
    enabled && !onComputer ? CLAUDE_CODE_CATALOG_KEY : null,
  );
  if (onComputer) {
    return {
      models: computer ? computer.claudeCode.map((model): ClaudeCodeCatalogModel => ({ ...model, source: "anthropic" })) : null,
      loading: enabled && computer === null,
      error: null,
      refresh: async (): Promise<ClaudeCodeCatalogModel[] | undefined> => undefined,
    };
  }

  return {
    models: data ?? null,
    loading: enabled && (isLoading || isFetching),
    error: error?.message ?? null,
    refresh,
  };
}
