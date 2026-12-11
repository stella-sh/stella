import { createContext, useContext, useEffect, useRef } from "react";

export const OverlayFloor = createContext(0);

export function useOverlayRaise(base: number): number {
  return Math.max(base, useContext(OverlayFloor) + 2);
}

const openModals = new Set<{ raise: number }>();

export function topModalRaise(): number {
  let top = 0;
  for (const m of openModals) top = Math.max(top, m.raise);
  return top;
}

export function useModalRaise(base: number, open: boolean): number {
  const nested = useOverlayRaise(base);
  const placed = useRef<number | null>(null);
  if (!open) placed.current = null;
  else if (placed.current === null) placed.current = Math.max(nested, topModalRaise() + 3);
  const raise = placed.current ?? nested;
  useEffect(() => {
    if (!open) return;
    const entry = { raise };
    openModals.add(entry);
    return () => void openModals.delete(entry);
  }, [open, raise]);
  return raise;
}
