import { useCallback, useEffect, useId, useSyncExternalStore } from "react";

type AnimationCandidate = { id: string; order: number; priority: number };

const candidatesByGroup = new Map<string, Map<string, AnimationCandidate>>();
const ownerByGroup = new Map<string, string | null>();
const listenersByGroup = new Map<string, Set<() => void>>();
let nextOrder = 0;

export const selectExclusiveAnimationOwner = (
  candidates: Iterable<AnimationCandidate>,
): string | null => {
  let owner: AnimationCandidate | null = null;
  for (const candidate of candidates) {
    if (
      !owner ||
      candidate.priority > owner.priority ||
      (candidate.priority === owner.priority && candidate.order > owner.order)
    ) {
      owner = candidate;
    }
  }
  return owner?.id ?? null;
};

const recomputeOwner = (group: string): boolean => {
  const prev = ownerByGroup.get(group) ?? null;
  const candidates = candidatesByGroup.get(group);
  const next = candidates && candidates.size > 0 ? selectExclusiveAnimationOwner(candidates.values()) : null;
  if (next === null) ownerByGroup.delete(group);
  else ownerByGroup.set(group, next);
  return prev !== next;
};

const getOwner = (group: string): string | null => ownerByGroup.get(group) ?? null;

const emit = (group: string) => {
  for (const listener of listenersByGroup.get(group) ?? []) listener();
};

const register = (group: string, id: string, priority: number) => {
  let candidates = candidatesByGroup.get(group);
  if (!candidates) {
    candidates = new Map();
    candidatesByGroup.set(group, candidates);
  }
  candidates.set(id, { id, order: nextOrder++, priority });
  if (recomputeOwner(group)) emit(group);
  return () => {
    candidates.delete(id);
    if (candidates.size === 0) candidatesByGroup.delete(group);
    if (recomputeOwner(group)) emit(group);
  };
};

const NOOP_UNSUB = () => {};

export const useExclusiveAnimation = (
  group: string | undefined,
  candidate: boolean,
  priority = 0,
): boolean => {
  const id = useId();
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!group) return NOOP_UNSUB;
      let listeners = listenersByGroup.get(group);
      if (!listeners) {
        listeners = new Set();
        listenersByGroup.set(group, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) listenersByGroup.delete(group);
      };
    },
    [group],
  );
  const getSnapshot = useCallback(() => (group ? getOwner(group) : id), [group, id]);
  const getServerSnapshot = useCallback(() => id, [id]);
  const owner = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    if (!group || !candidate) return;
    return register(group, id, priority);
  }, [candidate, group, id, priority]);

  return candidate && (!group || owner === id);
};
