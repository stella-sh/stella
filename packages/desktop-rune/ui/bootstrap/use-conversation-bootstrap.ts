import { useEffect } from "react";
import {
  getOrCreateLocalConversationId,
  isLocalChatApiAvailable,
} from "@/features/chat/services/local-chat-store";
import { preseedFirstRunWelcome } from "@/features/welcome/first-run";
import {
  configurePiRuntime,
  getOrCreateDeviceId,
} from "@/platform/desktop/device";
import { useBootstrapState } from "./bootstrap-state";

const CONVERSATION_BOOTSTRAP_TIMEOUT_MS = 45_000;
const CONVERSATION_BOOTSTRAP_RETRY_MS = [60, 120, 200, 350];

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });

type EagerBootstrap = {
  hostPromise: Promise<void>;
  devicePromise: Promise<string>;
  conversationPromise: Promise<string>;
};

let eagerBootstrap: EagerBootstrap | null = null;

const startEagerBootstrap = (): EagerBootstrap | null => {
  if (typeof window === "undefined" || !isLocalChatApiAvailable()) {
    return null;
  }
  const hostPromise = configurePiRuntime();
  const devicePromise = getOrCreateDeviceId();
  const conversationPromise = getOrCreateLocalConversationId();
  // Prevent unhandled rejection warnings if an early attempt fails before the hook awaits it.
  void hostPromise.catch(() => undefined);
  void devicePromise.catch(() => undefined);
  void conversationPromise.then(
    (conversationId) => preseedFirstRunWelcome(conversationId),
    () => undefined,
  );
  return { hostPromise, devicePromise, conversationPromise };
};

eagerBootstrap = startEagerBootstrap();

export const useConversationBootstrap = () => {
  const { bootstrapAttempt, markFailed, markPreparing, markReady } =
    useBootstrapState();

  useEffect(() => {
    let cancelled = false;

    const run = async () => {
      if (bootstrapAttempt > 0) {
        markPreparing();
      }

      if (!isLocalChatApiAvailable()) {
        markReady();
        return;
      }

      const initial = bootstrapAttempt === 0 ? eagerBootstrap : null;
      eagerBootstrap = null;
      const hostPromise = initial?.hostPromise ?? configurePiRuntime();
      const devicePromise = initial?.devicePromise ?? getOrCreateDeviceId();
      const settleRuntime = () =>
        Promise.allSettled([hostPromise, devicePromise]);
      const startedAt = performance.now();
      let retryIndex = 0;
      let pendingConversation = initial?.conversationPromise ?? null;

      try {
        while (!cancelled) {
          try {
            const conversationPromise =
              pendingConversation ?? getOrCreateLocalConversationId();
            pendingConversation = null;
            const [conversationId] = await Promise.all([
              conversationPromise,
              settleRuntime(),
            ]);

            if (cancelled) {
              return;
            }

            if (bootstrapAttempt === 0) {
              preseedFirstRunWelcome(conversationId);
            }
            markReady();
            return;
          } catch (error) {
            if (performance.now() - startedAt >= CONVERSATION_BOOTSTRAP_TIMEOUT_MS) {
              throw error;
            }
            const delay =
              CONVERSATION_BOOTSTRAP_RETRY_MS[
                Math.min(retryIndex, CONVERSATION_BOOTSTRAP_RETRY_MS.length - 1)
              ]!;
            retryIndex += 1;
            await wait(delay);
          }
        }
      } catch (error) {
        if (cancelled) {
          return;
        }

        markFailed(
          error instanceof Error && error.message
            ? error.message
            : "Stella could not finish starting.",
        );
      }
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [bootstrapAttempt, markFailed, markPreparing, markReady]);
};
