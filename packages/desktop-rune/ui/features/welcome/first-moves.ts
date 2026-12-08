import { useEffect, useSyncExternalStore } from "react";
import type { StarterTap } from "@stella/contracts/telemetry/anonymous-counts";
import { Icons, type IconData } from "../../kit";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";

export type FirstMove = { id: Extract<StarterTap, "computer" | "downloads" | "tracker">; icon: IconData };

export const FIRST_MOVES: readonly FirstMove[] = [
  { id: "computer", icon: Icons.stella.Monitor },
  { id: "downloads", icon: Icons.stella.FolderOpen },
  { id: "tracker", icon: Icons.stella.ClipboardList },
];

export const sendStarter = (text: string, starter: StarterTap): void => {
  window.dispatchEvent(new CustomEvent<StellaSendMessageDetail>(STELLA_SEND_MESSAGE_EVENT, { detail: { text, starter } }));
};

let shown = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = () => shown > 0;

export function useShowFirstMoves(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    shown += 1;
    for (const listener of listeners) listener();
    return () => {
      shown -= 1;
      for (const listener of listeners) listener();
    };
  }, [active]);
}

export const useFirstMovesShown = (): boolean => useSyncExternalStore(subscribe, snapshot, snapshot);
