import { useSyncExternalStore } from "react";
import type { ActionCardResult } from "@stella/contracts/action-cards";

/**
 * What happened after a card was approved (paid, sent, done, failed), keyed by card id. Filled from the chat's
 * ask_user card_result tool results, which may land turns after the card was answered, so a folded card anywhere
 * above turns into the receipt.
 */
let results: ReadonlyMap<string, ActionCardResult> = new Map();
const listeners = new Set<() => void>();

export const noteActionCardResults = (entries: Iterable<readonly [string, ActionCardResult]>): void => {
  let next: Map<string, ActionCardResult> | null = null;
  for (const [cardId, result] of entries) {
    const current = (next ?? results).get(cardId);
    if (current && current.status === result.status && current.confirmation === result.confirmation && current.note === result.note) continue;
    next ??= new Map(results);
    next.set(cardId, result);
  }
  if (!next) return;
  results = next;
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const snapshot = () => results;

export const useActionCardResult = (cardId: string): ActionCardResult | undefined =>
  useSyncExternalStore(subscribe, snapshot, snapshot).get(cardId);