import {
  newSignInAttemptId,
  wakeableSleep,
  type SignInHandoffIo,
} from "@stella/contracts/auth-handoff";
import {
  fetchWithDeadline,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";
import { steadyNow } from "@stella/contracts/server-clock";

export const createSignInAttemptId = (): string =>
  newSignInAttemptId((count) => crypto.getRandomValues(new Uint8Array(count)));

/**
 * Handoff I/O for one watch. `wake` checks at once (after sleep or when the window comes back)
 * without moving any deadline; the returned cleanup stops listening.
 */
export const signInHandoffIo = (): { io: SignInHandoffIo; dispose: () => void } => {
  const { sleep, wake } = wakeableSleep();
  const onVisible = () => {
    if (document.visibilityState === "visible") wake();
  };
  window.addEventListener("focus", wake);
  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", onVisible);
  return {
    io: {
      request: (url, init) =>
        fetchWithDeadline(fetch, url, init, {
          label: init.method === "POST" ? "sign-in" : "sign-in status",
          timeoutMs: init.method === "POST" ? REQUEST_BUDGET_MS.call : REQUEST_BUDGET_MS.lookup,
        }),
      now: steadyNow,
      sleep,
    },
    dispose: () => {
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", onVisible);
      wake();
    },
  };
};
