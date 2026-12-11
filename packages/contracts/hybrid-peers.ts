import * as SecureStore from "expo-secure-store";
import {
  hybridPinKey,
  hybridPinServer,
  type HybridPinPurpose,
  type UserAskHybridPeers,
} from "@stella/contracts/user-ask-seal";
import { env } from "../config/env";

const LEGACY_USER_ASK_PEERS = "stella.userAsk.hybridPeers.v1";
const LEGACY_TRANSFER_SEEN = "stella.cloudBrowser.transferHybridSeen.v1";

const legacyPinned = (purpose: HybridPinPurpose, peer: string): boolean => {
  if (purpose === "browser-transfer") return SecureStore.getItem(LEGACY_TRANSFER_SEEN) === "1";
  const stored = SecureStore.getItem(LEGACY_USER_ASK_PEERS);
  if (stored === null) return false;
  try {
    const parsed = JSON.parse(stored) as unknown;
    return !Array.isArray(parsed) || parsed.includes(peer);
  } catch {
    return true;
  }
};

export const hybridPins = (purpose: HybridPinPurpose): UserAskHybridPeers => {
  const keyOf = (peer: string) => hybridPinKey({ server: hybridPinServer(env.backendUrl ?? ""), peer, purpose });
  return {
    has: (peer) => SecureStore.getItem(keyOf(peer)) === "1" || legacyPinned(purpose, peer),
    add: (peer) => {
      const key = keyOf(peer);
      if (SecureStore.getItem(key) === "1") return;
      SecureStore.setItem(key, "1");
      if (SecureStore.getItem(key) !== "1") {
        throw new Error("Stella couldn't remember that this key was post-quantum, so nothing was sent.");
      }
    },
  };
};
