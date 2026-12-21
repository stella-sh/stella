import { createContext, useCallback, useContext, useSyncExternalStore } from "react";

/**
 * The natural size of what a viewer item shows (an image's pixels), so the viewer, which shows a file as the object
 * itself, can size its frame to it. Keyed by viewer item id.
 */
type Size = { w: number; h: number };

const sizes = new Map<string, Size>();
const listeners = new Set<() => void>();

export const noteObjectSize = (id: string, w: number, h: number): void => {
  if (!(w > 0 && h > 0)) return;
  const known = sizes.get(id);
  if (known && known.w === w && known.h === h) return;
  sizes.set(id, { w, h });
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useObjectSize = (id: string | null): Size | null =>
  useSyncExternalStore(
    subscribe,
    () => (id ? (sizes.get(id) ?? null) : null),
    () => null,
  );

/** The viewer item id whose size a body reports, and whether it is drawn frameless (no padding or rounding of its own). */
export const ObjectSizeContext = createContext<string | null>(null);
export const ObjectFrameContext = createContext(false);

export const useReportObjectSize = () => {
  const id = useContext(ObjectSizeContext);
  return useCallback((w: number, h: number) => {
    if (id) noteObjectSize(id, w, h);
  }, [id]);
};