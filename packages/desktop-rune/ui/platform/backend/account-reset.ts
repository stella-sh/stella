import type { BackendRequestError } from "@stella/contracts/backend/client";
import { backendClient } from "./backend-client";

const RESET_WAIT_MS = 180_000;

/**
 * Resolves once the cloud has finished deleting the account's data after `account.reset`. Until
 * then it refuses new work for the account, and a conversation made in the meantime would be
 * deleted under the app, so the app waits here before it starts over. A backend without the view
 * (older self-hosted servers) answers at once; after three minutes it stops waiting.
 */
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
