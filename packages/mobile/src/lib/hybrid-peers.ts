import * as SecureStore from "expo-secure-store";
import type { UserAskHybridPeers } from "@stella/contracts/user-ask-seal";

const read = (key: string): string[] => {
  try {
    const parsed = JSON.parse(SecureStore.getItem(key) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((peer): peer is string => typeof peer === "string") : [];
  } catch {
    return [];
  }
};

export const persistedHybridPeers = (key: string): UserAskHybridPeers => ({
  has: (peer) => read(key).includes(peer),
  add: (peer) => {
    const peers = read(key);
    if (peers.includes(peer)) return;
    SecureStore.setItem(key, JSON.stringify([...peers, peer].sort()));
  },
});
