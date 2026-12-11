import { useCallback, useEffect, useState } from "react";
import type {
  PiChatBrainResult,
  PiChatMoveTarget,
} from "@stella/contracts/pi-chat";
import { onConversationBrainChanged } from "./conversation-brain-signal";

const api = () =>
  typeof window === "undefined" ? undefined : window.desktop?.piChat;

export const conversationBrainAvailable = (): boolean => api() !== undefined;

export function useConversationBrain(conversationId: string | null) {
  const [state, setState] = useState<{
    conversationId: string;
    brain: PiChatBrainResult;
  } | null>(null);
  const [moving, setMoving] = useState(false);

  const read = useCallback(
    async (fresh = false) => {
      const chat = api();
      if (!chat || !conversationId) return;
      const brain = (await chat.request({
        op: "brain",
        conversationId,
        ...(fresh ? { fresh: true } : {}),
      })) as PiChatBrainResult;
      setState({ conversationId, brain });
    },
    [conversationId],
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
            setState({ conversationId, brain: event.brain });
        }
      },
    );
    return () => {
      stopSignal();
      window.removeEventListener("focus", refresh);
      unsubscribe?.();
    };
  }, [conversationId, read]);

  const move = useCallback(
    async (target: PiChatMoveTarget): Promise<void> => {
      const chat = api();
      if (!chat || !conversationId) return;
      setMoving(true);
      try {
        const brain = (await chat.request({
          op: "move",
          conversationId,
          target,
        })) as PiChatBrainResult;
        setState({ conversationId, brain });
      } finally {
        setMoving(false);
      }
    },
    [conversationId],
  );

  return {
    brain: state?.conversationId === conversationId ? state.brain : undefined,
    moving,
    refresh: () => read(),
    move,
  };
}

const computerName = (label: string | undefined): string | undefined =>
  label?.trim().replace(/\.local$/iu, "") || undefined;

/** The place the user chose for this chat and, while that computer is away, where Stella works until it is back. */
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
    ? "this computer"
    : (computerName(labelOf(away.deviceId)) ??
      computerName(away.label) ??
      "your computer");
  const where = brain.here
    ? "on this computer"
    : brain.target.mode === "cloud"
      ? "in the cloud"
      : `on ${computerName(brain.label) ?? computerName(labelOf(brain.target.deviceId)) ?? "another computer"}`;
  return {
    chosen: awayHere
      ? { mode: "automatic" }
      : { mode: "device", deviceId: away.deviceId },
    awayNote: `Working ${where} until ${awayName} is back`,
  };
}
