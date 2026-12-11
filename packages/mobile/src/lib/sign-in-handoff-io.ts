import { AppState } from "react-native";
import * as Crypto from "expo-crypto";
import {
  newSignInAttemptId,
  wakeableSleep,
  type SignInHandoffIo,
} from "@stella/contracts/auth-handoff";
import { REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { steadyNow } from "@stella/contracts/server-clock";
import { fetchWithinDeadline } from "./cloud-request";

export const createSignInAttemptId = (): string =>
  newSignInAttemptId((count) => Crypto.getRandomBytes(count));

/**
 * Handoff I/O for one watch. Coming back to the app checks at once without moving any deadline;
 * the returned cleanup stops listening.
 */
export const signInHandoffIo = (): { io: SignInHandoffIo; dispose: () => void } => {
  const { sleep, wake } = wakeableSleep();
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") wake();
  });
  return {
    io: {
      request: (url, init) =>
        fetchWithinDeadline(url, init, {
          label: init.method === "POST" ? "Finishing sign-in" : "Checking your sign-in link",
          timeoutMs: init.method === "POST" ? REQUEST_BUDGET_MS.call : REQUEST_BUDGET_MS.lookup,
        }),
      now: steadyNow,
      sleep,
    },
    dispose: () => {
      subscription.remove();
      wake();
    },
  };
};
