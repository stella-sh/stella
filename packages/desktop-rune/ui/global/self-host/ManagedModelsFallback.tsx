import { useEffect, useRef } from "react";
import type { LocalModelPreferences } from "@stella/contracts/desktop/desktop-types";
import { useClaudeLocalAccounts } from "@/features/claude/use-claude-local-accounts";
import { useChatGptProfiles } from "@/features/chatgpt/use-chatgpt-profiles";
import { initializeAccountModel } from "@/features/cloud/CloudModelSelectionBridge";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { useDesktopAuthSession } from "@/global/auth/services/auth-session";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/global/settings/lib/provider-default-models";
import type { ModelPickerEngine } from "@/global/settings/lib/engine-model-routing";
import { engineSwitchPatch, switchEngine } from "@/global/settings/lib/switch-engine";

const onStellaDefault = (preferences: LocalModelPreferences): boolean => {
  if ((preferences.agentRuntimeEngine ?? "default") !== "default") return false;
  const provider = preferences.modelOverrides?.orchestrator?.split("/")[0];
  return !(provider && DEFAULT_MODEL_BY_PROVIDER[provider]);
};

export function ManagedModelsFallback() {
  const claude = useClaudeLocalAccounts();
  const chatgpt = useChatGptProfiles();
  const session = useDesktopAuthSession();
  const signedIn = Boolean(
    (session.data as { user?: { id?: string } } | null | undefined)?.user?.id,
  );
  const engines = useCloudEngines(signedIn);
  // Signed in, this computer's model is the account's pick, which every device follows: only an
  // account without one gets this computer's engine, and the account decides that atomically.
  const accountHasPick = !signedIn
    ? false
    : engines === undefined
      ? null
      : typeof engines.selectedAt === "number";
  const done = useRef(false);

  useEffect(() => {
    if (done.current || !claude.loaded || !chatgpt.loaded) return;
    if (accountHasPick !== false || session.isPending) return;
    const target: ModelPickerEngine | null = claude.signedIn ? "claude_code_local" : chatgpt.usable ? "codex_cli" : null;
    if (!target) return;
    done.current = true;
    void (async () => {
      const outcome = signedIn
        ? await initializeAccountModel((preferences) =>
            onStellaDefault(preferences) ? engineSwitchPatch(preferences, target) : null,
          )
        : "unavailable";
      if (outcome === "seeded" || outcome === "kept") return;
      const preferences = await window.desktop?.system?.getLocalModelPreferences?.();
      if (preferences && onStellaDefault(preferences)) await switchEngine(target);
    })().catch(() => {
      done.current = false;
    });
  }, [accountHasPick, chatgpt.loaded, chatgpt.usable, claude.loaded, claude.signedIn, session.isPending, signedIn]);

  return null;
}
