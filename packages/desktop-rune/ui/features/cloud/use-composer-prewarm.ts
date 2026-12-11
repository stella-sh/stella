import {
  composerPrewarmPath,
  type ComposerPrewarmTarget,
} from "@stella/contracts/composer-prewarm";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";
import { useEffect } from "react";
import { getAuthHeaders } from "@/global/auth/services/auth-token";
import { getExecutionTargetSnapshot } from "../execution-placement/execution-target-store";
import { getCloudExecutionSelectionSnapshot } from "./cloud-execution-store";
import { isWebShell } from "./cloud-composer-store";
import { isComputerOnlyExecution, useCloudRealtimeConfig } from "./use-conversation";

// The web, and a desktop sending this chat to Cloud, wake the chat's Claude Code
// container while the message is being typed, as the phone does: its start and
// Claude Code's install then overlap the typing instead of following the send.
// With any other engine the server boots only the owner's spare task container,
// so a task this message starts doesn't wait for one. The server decides
// whether the turn would really run there.
const prewarmTarget = (webShell: boolean): ComposerPrewarmTarget | null => {
  const target = getExecutionTargetSnapshot();
  if (target.mode === "cloud") return "cloud";
  // Elsewhere "automatic" means this desktop takes the turn itself.
  if (target.mode === "automatic" && webShell) return "automatic";
  return null;
};

export const useComposerPrewarm = (args: {
  conversationId: string | null;
  composing: boolean;
  enabled: boolean;
}): void => {
  const { conversationId, composing, enabled } = args;
  const { httpOrigin } = useCloudRealtimeConfig();
  useEffect(() => {
    if (!enabled || !composing || !conversationId || !httpOrigin) return;
    if (isRemoteConversation(conversationId)) return;
    const target = prewarmTarget(isWebShell());
    if (!target) return;
    const selection = getCloudExecutionSelectionSnapshot();
    const execution =
      selection && !isComputerOnlyExecution(selection) ? selection : undefined;
    void (async () => {
      await fetch(`${httpOrigin}${composerPrewarmPath(conversationId)}`, {
        method: "POST",
        headers: await getAuthHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ target, ...(execution ? { execution } : {}) }),
        signal: AbortSignal.timeout(10_000),
      });
    })().catch(() => undefined);
  }, [composing, conversationId, enabled, httpOrigin]);
};
