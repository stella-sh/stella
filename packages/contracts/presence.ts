import { useEffect } from "react";
import { AppState, Platform, type AppStateStatus } from "react-native";
import { PRESENCE_ACTIVE_EVERY_MS } from "@stella/contracts/backend/presence";
import { callBackendQuietly } from "./backend";

// Tells the account this phone is in use (`presence.active`), so Stella knows when the user is around
// and can catch them up when they come back. Opening or foregrounding the app says so at once; touches
// and typing say so at most every PRESENCE_ACTIVE_EVERY_MS. Never while signed out or in the background.

const LABEL = Platform.OS === "ios" ? (Platform.isPad ? "iPad" : "iPhone") : "Android phone";

let account: string | null = null;
/** The last account signed in here, so a session that only blinked out doesn't count as signing in. */
let lastAccount: string | null = null;
let sentAt = 0;

const send = () => {
  sentAt = Date.now();
  try {
    void callBackendQuietly("presence.active", { surface: "phone", label: LABEL }).catch(() => {});
  } catch {
    // No backend configured: nothing to tell.
  }
};

const sayActive = () => {
  if (account === null || AppState.currentState !== "active") return;
  send();
};

/** The user touched or typed in Stella. Cheap enough for every touch: one timestamp compare. */
export const notePresenceUse = (): void => {
  if (Date.now() - sentAt < PRESENCE_ACTIVE_EVERY_MS) return;
  sayActive();
};

let appState: AppStateStatus = AppState.currentState;
AppState.addEventListener("change", (next) => {
  const before = appState;
  appState = next;
  // Back from the background (or a launch into it) says so at once; a passing system sheet only
  // made the app inactive, so returning from that counts as use.
  if (next !== "active") return;
  if (before === "background" || before === "unknown") sayActive();
  else notePresenceUse();
});

/** Follows the signed-in account (null while signed out); signing in or switching account says so at once. */
export function usePresenceAccount(userId: string | null): void {
  useEffect(() => {
    if (account === userId) return;
    account = userId;
    if (userId === null || userId === lastAccount) return;
    lastAccount = userId;
    sentAt = 0;
    sayActive();
  }, [userId]);
}