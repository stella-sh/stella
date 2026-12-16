import type { OpenCodeStatus } from "@stella/contracts/opencode-cli";
import { createResourceStore, useResourceStore } from "@/shared/lib/resource-cache";

const store = createResourceStore<"here", OpenCodeStatus | null>({
  fetcher: async () => (await window.desktop?.system?.openCodeStatus?.()) ?? null,
  staleMs: 30_000,
});

export function useOpenCode(enabled = true) {
  return useResourceStore(store, enabled ? "here" : null);
}
