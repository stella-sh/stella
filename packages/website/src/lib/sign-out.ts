"use client";

import { authClient, writeSessionToken } from "./auth-client";
import { clearCachedToken } from "./auth-token";

export async function signOut(): Promise<void> {
  try {
    await authClient.signOut();
  } finally {
    writeSessionToken(null);
    clearCachedToken();
    await import("./backend")
      .then((module) => module.reconnectBackendClient())
      .catch(() => undefined);
  }
}
