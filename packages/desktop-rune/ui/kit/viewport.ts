import { useRef, useSyncExternalStore } from "react";

const subscribe = (onChange: () => void) => {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
};
const stayStill = () => () => {};

export function useViewport<T extends string | number | boolean | null>(select: (width: number, height: number) => T, active = true): T {
  const last = useRef<{ value: T } | null>(null);
  const value = useSyncExternalStore(active ? subscribe : stayStill, () =>
    active || !last.current ? select(window.innerWidth, window.innerHeight) : last.current.value,
  );
  last.current = { value };
  return value;
}
