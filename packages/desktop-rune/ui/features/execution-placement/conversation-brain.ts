import { useCallback, useEffect, useState } from "react";
import type {
  PiChatBrainResult,
  PiChatMoveTarget,
} from "@stella/contracts/pi-chat";
import { onConversationBrainChanged } from "./conversation-brain-signal";
import { translateNow } from "@/shared/i18n";

const api = () =>
  typeof window === "undefined" ? undefined : window.desktop?.piChat;

const knownBrains = new Map<string, PiChatBrainResult>();

export const conversationBrainAvailable = (): boolean => api() !== undefined;

export function useConversationBrain(conversationId: string | null) {
  const [state, setState] = useState<{
    conversationId: string;
    brain: PiChatBrainResult;
  } | null>(null);

  const settle = useCallback((id: string, brain: PiChatBrainResult) => {
    knownBrains.set(id, brain);
    setState({ conversationId: id, brain });
  }, []);

  const read = useCallback(
    async (fresh = false) => {
      const chat = api();
      if (!chat || !conversationId) return;
      const brain = (await chat.request({
        op: "brain",
        conversationId,
        ...(fresh ? { fresh: true } : {}),
      })) as PiChatBrainResult;
      settle(conversationId, brain);
    },
    [conversationId, settle],
  );

  useEffect(() => {
    if (!conversationId || !api()) return;
    const refresh = () => {
      if (document.visibilityState === "visible") {
        void read().catch(() => undefined);
      }
    };
    void read().catch(() => undefined);
    const stopSignal = onConversationBrainChanged((changed) => {
      if (changed === conversationId) void read(true).catch(() => undefined);
    });
    window.addEventListener("focus", refresh);
    const unsubscribe = api()?.onEvents(
      ({ conversationId: changed, events }) => {
        if (changed !== conversationId) return;
        for (const event of events) {
          if (event.type === "brain")
            settle(conversationId, event.brain);
        }
      },
    );
    return () => {
      stopSignal();
      window.removeEventListener("focus", refresh);
      unsubscribe?.();
    };
  }, [conversationId, read, settle]);

  const move = useCallback(
    async (target: PiChatMoveTarget): Promise<void> => {
      const chat = api();
      if (!chat || !conversationId) return;
      const brain = (await chat.request({
        op: "move",
        conversationId,
        target,
      })) as PiChatBrainResult;
      settle(conversationId, brain);
    },
    [conversationId, settle],
  );

  return {
    brain: state?.conversationId === conversationId ? state.brain : conversationId ? knownBrains.get(conversationId) : undefined,
    refresh: () => read(),
    move,
  };
}

const computerName = (label: string | undefined): string | undefined =>
  label?.trim().replace(/\.local$/iu, "") || undefined;

export function chosenBrainPlace(
  brain: PiChatBrainResult | undefined,
  currentDeviceId: string | null,
  labelOf: (deviceId: string) => string | undefined,
): { chosen: PiChatMoveTarget; awayNote?: string } {
  const running: PiChatMoveTarget =
    !brain || brain.here ? { mode: "automatic" } : brain.target;
  const away = brain?.away;
  if (!brain || !away) return { chosen: running };
  const awayHere = away.deviceId === currentDeviceId;
  const awayName = awayHere
    ? translateNow("app.chat.brainPlace.thisComputer")
    : (computerName(labelOf(away.deviceId)) ??
      computerName(away.label) ??
      translateNow("app.chat.brainPlace.yourComputer"));
  const awayNote = brain.here
    ? translateNow("app.chat.brainPlace.workingHereUntil", { away: awayName })
    : brain.target.mode === "cloud"
      ? translateNow("app.chat.brainPlace.workingInCloudUntil", { away: awayName })
      : translateNow("app.chat.brainPlace.workingOnUntil", {
          computer:
            computerName(brain.label) ??
            computerName(labelOf(brain.target.deviceId)) ??
            translateNow("app.chat.brainPlace.anotherComputer"),
          away: awayName,
        });
  return {
    chosen: awayHere
      ? { mode: "automatic" }
      : { mode: "device", deviceId: away.deviceId },
    awayNote,
  };
}
