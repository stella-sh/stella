import { useEffect, useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";
import { seedPiChatWelcome } from "@/features/chat/pi/pi-chat-store";
import { runtimeUnavailable } from "@/features/chat/pi/desktop-send-outbox";

const WELCOME_PENDING_KEY = "stella-welcome-pending";
// Set on a fresh install until Stella first answers, so the first screen stays on the welcome alone.
const FIRST_ANSWER_PENDING_KEY = "stella-first-answer-pending";
const FIRST_ANSWER_EVENT = "stella:first-answer";

const RETRY_MS = [80, 160, 350, 750, 1_500, 3_000];

let setupGeneration = 0;
let firstRunThisLaunch = false;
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

export const invalidateFirstRunPreseed = (): void => {
  initialBootPreseedAllowed = false;
  bootLocalConversationId = null;
  preseededTarget = null;
  setupGeneration += 1;
  cancelSpeculativeSeed();
};

export const startedFirstRun = (): boolean => firstRunThisLaunch;

export const noteFirstAnswer = (): void => {
  if (uiState.getItem(FIRST_ANSWER_PENDING_KEY) !== "1") return;
  uiState.removeItem(FIRST_ANSWER_PENDING_KEY);
  window.dispatchEvent(new Event(FIRST_ANSWER_EVENT));
};

const subscribeFirstAnswer = (listener: () => void) => {
  window.addEventListener(FIRST_ANSWER_EVENT, listener);
  const stop = uiState.onExternalChange((key) => {
    if (key === FIRST_ANSWER_PENDING_KEY) listener();
  });
  return () => {
    window.removeEventListener(FIRST_ANSWER_EVENT, listener);
    stop();
  };
};
export const firstAnswerPending = () => uiState.getItem(FIRST_ANSWER_PENDING_KEY) === "1";

export const useAwaitingFirstAnswer = (): boolean => useSyncExternalStore(subscribeFirstAnswer, firstAnswerPending, () => false);

export const beginFirstRun = (): void => {
  firstRunThisLaunch = true;
  setupGeneration += 1;
  preseededTarget = null;
  cancelSpeculativeSeed();
  uiState.setItem(WELCOME_PENDING_KEY, "1");
  uiState.setItem(FIRST_ANSWER_PENDING_KEY, "1");
  if (initialBootPreseedAllowed && bootLocalConversationId) {
    startSpeculativeSeed(bootLocalConversationId, setupGeneration);
  }
};

export const preseedFirstRunWelcome = (conversationId: string): void => {
  if (!initialBootPreseedAllowed || !conversationId.startsWith("local_")) return;
  bootLocalConversationId = conversationId;
  if (uiState.getItem(WELCOME_PENDING_KEY) === "1") {
    startSpeculativeSeed(conversationId, setupGeneration);
  }
};

export function useFirstRunWelcome(conversationId: string | null): void {
  useEffect(() => {
    if (!conversationId || uiState.getItem(WELCOME_PENDING_KEY) !== "1") return;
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
