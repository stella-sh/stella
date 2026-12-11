import { useEffect } from "react";
import { uiState } from "@/platform/ui-state";
import { seedPiChatWelcome } from "@/features/chat/pi/pi-chat-store";
import { runtimeUnavailable } from "@/features/chat/pi/desktop-send-outbox";

// A new install goes through setup, then opens on its chat, whose first
// message is Stella's short welcome with the Meet Stella guide under it.

const WELCOME_PENDING_KEY = "stella-welcome-pending";

const RETRY_MS = [80, 160, 350, 750, 1_500, 3_000];

let setupGeneration = 0;
let initialBootPreseedAllowed = true;
let bootLocalConversationId: string | null = null;
let preseededTarget: { conversationId: string; generation: number } | null = null;
let activeSpeculativeCancel: (() => void) | null = null;

const cancelSpeculativeSeed = (): void => {
  activeSpeculativeCancel?.();
  activeSpeculativeCancel = null;
};

const startSpeculativeSeed = (conversationId: string, generation: number): void => {
  if (!initialBootPreseedAllowed || !conversationId.startsWith("local_")) return;
  if (uiState.getItem(WELCOME_PENDING_KEY) !== "1") return;
  if (preseededTarget?.conversationId === conversationId && preseededTarget.generation === generation) {
    return;
  }
  cancelSpeculativeSeed();

  let live = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;

  const cancel = () => {
    live = false;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (activeSpeculativeCancel === cancel) activeSpeculativeCancel = null;
  };
  activeSpeculativeCancel = cancel;

  const retry = () => {
    if (!live || generation !== setupGeneration || uiState.getItem(WELCOME_PENDING_KEY) !== "1") {
      cancel();
      return;
    }
    const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!;
    attempt += 1;
    timer = setTimeout(seed, delay);
  };

  const seed = () => {
    if (!live || generation !== setupGeneration || uiState.getItem(WELCOME_PENDING_KEY) !== "1") {
      cancel();
      return;
    }
    void seedPiChatWelcome(conversationId).then(
      (reached) => {
        if (!live || generation !== setupGeneration) return;
        if (reached === null) return retry();
        // Speculative pre-seeding never consumes the global pending marker: only the
        // confirmed chat opened after setup consumes it.
        if (reached === true) {
          preseededTarget = { conversationId, generation };
        }
        cancel();
      },
      (error: unknown) => {
        if (!live || generation !== setupGeneration) return;
        if (runtimeUnavailable(error)) return retry();
        cancel();
        console.warn("[first-run] Couldn't pre-seed the welcome", error);
      },
    );
  };

  seed();
};

// Called when setup resets or completes so stale boot-time targets can never be reused on replay.
export const invalidateFirstRunPreseed = (): void => {
  initialBootPreseedAllowed = false;
  bootLocalConversationId = null;
  preseededTarget = null;
  setupGeneration += 1;
  cancelSpeculativeSeed();
};

// Called when a new install starts setup: its first chat gets the welcome.
export const beginFirstRun = (): void => {
  setupGeneration += 1;
  preseededTarget = null;
  cancelSpeculativeSeed();
  uiState.setItem(WELCOME_PENDING_KEY, "1");
  if (initialBootPreseedAllowed && bootLocalConversationId) {
    startSpeculativeSeed(bootLocalConversationId, setupGeneration);
  }
};

// Pre-seed the fresh install's default local conversation during initial onboarding boot only.
export const preseedFirstRunWelcome = (conversationId: string): void => {
  if (!initialBootPreseedAllowed || !conversationId.startsWith("local_")) return;
  bootLocalConversationId = conversationId;
  if (uiState.getItem(WELCOME_PENDING_KEY) === "1") {
    startSpeculativeSeed(conversationId, setupGeneration);
  }
};

// The welcome goes into the first chat this install opens. A chat kept on this
// computer gets it here; an account's chat already has the cloud's. A first
// launch often opens the chat before Stella's runtime has connected, so the
// welcome waits for it.
export function useFirstRunWelcome(conversationId: string | null): void {
  useEffect(() => {
    if (!conversationId || uiState.getItem(WELCOME_PENDING_KEY) !== "1") return;
    // The confirmed target owns the welcome marker now: stop any unconfirmed speculative retries.
    cancelSpeculativeSeed();
    initialBootPreseedAllowed = false;
    const generation = setupGeneration;

    if (!conversationId.startsWith("local_")) {
      uiState.removeItem(WELCOME_PENDING_KEY);
      preseededTarget = null;
      return;
    }

    if (preseededTarget?.conversationId === conversationId && preseededTarget.generation === generation) {
      uiState.removeItem(WELCOME_PENDING_KEY);
      preseededTarget = null;
      return;
    }

    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const retry = () => {
      if (!live || generation !== setupGeneration || uiState.getItem(WELCOME_PENDING_KEY) !== "1") return;
      const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!;
      attempt += 1;
      timer = setTimeout(seed, delay);
    };

    const seed = () => {
      if (!live || generation !== setupGeneration || uiState.getItem(WELCOME_PENDING_KEY) !== "1") return;
      void seedPiChatWelcome(conversationId).then(
        (reached) => {
          if (!live || generation !== setupGeneration) return;
          if (reached === null) return retry();
          uiState.removeItem(WELCOME_PENDING_KEY);
          preseededTarget = null;
        },
        (error: unknown) => {
          if (!live || generation !== setupGeneration) return;
          if (runtimeUnavailable(error)) return retry();
          console.warn("[first-run] Couldn't add the welcome", error);
        },
      );
    };

    seed();
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [conversationId]);
}
