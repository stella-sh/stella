import type { BackendRequestError } from "@stella/contracts/backend/client";
import { backendClient } from "./backend-client";

const RESET_WAIT_MS = 180_000;

export const waitForAccountReset = (): Promise<void> =>
  new Promise<void>((resolve) => {
    let settled = false;
    let stop: (() => void) | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop?.();
      resolve();
    };
    const timer = setTimeout(finish, RESET_WAIT_MS);
    stop = backendClient.watch(
      "account.resetStatus",
      {},
      (status) => {
        if (!status.resetting) finish();
      },
      (error: BackendRequestError) => {
        if (!error.retryable) finish();
      },
    );
    if (settled) stop();
  });
